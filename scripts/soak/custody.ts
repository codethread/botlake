import assert from "node:assert/strict";
import { open, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { z } from "zod";

import { requestLine, type System } from "../../tests/blackbox/fixtures/system.ts";

const heartbeat = `import { statSync } from "node:fs";
const leasePath = Bun.argv[1];
let tick = 0;
let mtime;
let refreshedAt = performance.now();
for (;;) {
  const lease = statSync(leasePath, { throwIfNoEntry: false });
  if (lease === undefined) break;
  if (lease.mtimeMs !== mtime) {
    mtime = lease.mtimeMs;
    refreshedAt = performance.now();
  }
  if (performance.now() - refreshedAt > 120_000) throw new Error("custody soak lease expired");
  console.log("tick", process.pid, ++tick);
  await Bun.sleep(250);
}
console.log("stopped", process.pid, tick);
`;

const replySchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
]);
const factSchema = z.object({
  handle: z.string().min(1),
  owner: z.string(),
  key: z.string(),
  phase: z.enum(["starting", "running", "terminal"]),
  output: z.object({ stdout_ref: z.string(), stderr_ref: z.string() }),
  exit: z.object({ code: z.int(), signal: z.string().nullable() }).optional(),
  cancellation: z.unknown().optional(),
  launch_failure: z.unknown().optional(),
});
const inspectSchema = z.object({
  members: z.array(
    z.object({
      path: z.string(),
      state: z.string(),
      pid: z.int().positive().nullable(),
      generation: z.string().nullable(),
      recoveries: z.int().nonnegative(),
      lastExit: z.object({ generation: z.string() }).nullable(),
      transitions: z.array(
        z.object({
          from: z.string(),
          to: z.string(),
          event: z.string(),
          generation: z.string().nullable(),
        }),
      ),
    }),
  ),
});

async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  ms: number,
  label: string,
) {
  const deadline = performance.now() + ms;
  do {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(50);
  } while (performance.now() < deadline);
  throw new Error(`${label} not observed within ${ms} ms`);
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

/** The parent owns the disposable supervisor and calls probe, churn and finish serially. */
export async function startCustody(host: System) {
  const dir = await realpath(host.dir);
  const home = await realpath(host.home);
  assert.ok(inside(dir, home), "custody soak requires a home inside the disposable fixture");
  const makeLake = async (name: string) => {
    const path = await realpath(await host.workspace(name, []));
    assert.ok(inside(dir, path), `soak lake is outside fixture directory: ${path}`);
    return path;
  };
  const ownerLake = await makeLake("soak-custody");
  const churnLake = await makeLake("soak-churn");

  async function wire(operation: string, workspace: string, payload: object) {
    const request = requestLine({
      protocol_version: 1,
      request_id: crypto.randomUUID(),
      operation,
      workspace,
      payload,
    });
    const reply = await within(host.wire(request), 5_000, `${operation} ${workspace}`);
    return replySchema.parse(JSON.parse(reply));
  }
  async function call(operation: string, workspace: string, payload: object = {}) {
    const reply = await wire(operation, workspace, payload);
    if (!reply.ok) throw new Error(`${operation} ${workspace}: ${reply.error.message}`);
    return reply.result;
  }

  const lifecycle = (command: "start" | "restart", workspace: string) =>
    host.botlake(["lake", command, "--workspace", workspace]);
  await lifecycle("start", ownerLake);
  await lifecycle("start", churnLake);
  const config = join(churnLake, ".botlake/lake.ts");
  const healthyConfig = await readFile(config);
  const key = crypto.randomUUID();
  const owner = "custody-soak";
  const lease = join(ownerLake, `live-${key}`);
  const stopHeartbeat = () => rm(lease, { force: true });
  const stats = {
    probes: 0,
    ticks: 0,
    nativeRecords: 0,
    restarts: 0,
    failedRecoveries: 0,
    restores: 0,
    stopped: false,
  };

  await writeFile(lease, "", { flag: "wx" });
  try {
    const launched = factSchema.parse(
      await call("process.launch", ownerLake, {
        owner,
        key,
        launch_spec: { argv: [process.execPath, "-e", heartbeat, "--", lease], cwd: ownerLake },
      }),
    );
    const selection = { handle: launched.handle };
    const get = async () => factSchema.parse(await call("process.get", ownerLake, selection));
    const listOwned = async () => {
      const records = z
        .array(factSchema)
        .parse(await call("process.list-owned", ownerLake, { owner }));
      stats.nativeRecords = records.length;
      return records;
    };
    const running = await get();
    assert.deepEqual(
      running,
      { ...launched, owner, key, phase: "running" },
      "custody failed to start with the original identity and handle",
    );
    const stdout = await realpath(running.output.stdout_ref);
    assert.ok(inside(home, stdout), `custody output is outside fixture home: ${stdout}`);
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    let partial = "";
    let inode: { dev: number; ino: number } | undefined;
    let pid: number | undefined;
    let stoppedLine = false;

    async function readOutput() {
      // Snapshot the current end and consume only new bytes; keep at most one partial line.
      const file = await open(stdout, "r");
      try {
        const { size, dev, ino } = await file.stat();
        inode ??= { dev, ino };
        assert.deepEqual({ dev, ino }, inode, "custody stdout was replaced");
        assert.ok(
          size >= offset && size - offset <= buffer.length,
          `custody stdout truncated or exceeded read budget: ${size} at ${offset}`,
        );
        while (offset < size) {
          const { bytesRead } = await file.read(buffer, 0, size - offset, offset);
          assert.ok(bytesRead > 0, "custody stdout ended before sampled size");
          offset += bytesRead;
          const lines = (partial + buffer.toString("utf8", 0, bytesRead)).split("\n");
          partial = lines.pop() ?? "";
          assert.ok(partial.length <= 64, "oversized custody output line");
          for (const line of lines) {
            assert.ok(!stoppedLine, "custody wrote after its stop marker");
            if (pid === undefined) {
              const match = /^tick ([1-9]\d*) 1$/u.exec(line);
              assert.ok(match !== null, `bad first custody tick: ${line}`);
              pid = z.int().positive().max(2_147_483_647).parse(Number(match[1]));
            }
            if (line === `stopped ${pid} ${stats.ticks}`) stoppedLine = true;
            else {
              assert.equal(
                line,
                `tick ${pid} ${stats.ticks + 1}`,
                "custody PID or tick sequence changed",
              );
              stats.ticks++;
            }
          }
        }
        return stats.ticks;
      } finally {
        await file.close();
      }
    }

    async function probe() {
      const now = new Date();
      await utimes(lease, now, now);
      assert.deepEqual(await get(), running, "live custody record changed");
      assert.deepEqual(
        await listOwned(),
        [running],
        "expected exactly the original live ledger record",
      );
      const before = await readOutput();
      await until(readOutput, (ticks) => ticks > before, 5_000, "fresh custody tick");
      assert.ok(pid !== undefined && !stoppedLine, "custody heartbeat stopped");
      process.kill(pid, 0);
      stats.probes++;
    }

    const member = async () => {
      const snapshot = inspectSchema.parse(await call("inspect", ""));
      const found = snapshot.members.find(({ path }) => path === churnLake);
      assert.ok(found !== undefined, `churn member missing from inspect: ${churnLake}`);
      return found;
    };
    const readyMember = async () => {
      const found = await member();
      assert.ok(
        found.state === "ready" && found.pid !== null && found.generation !== null,
        `churn member is not ready: ${JSON.stringify(found)}`,
      );
      return { ...found, pid: found.pid, generation: found.generation };
    };
    async function churn(failRecovery: boolean) {
      const before = await readyMember();
      if (failRecovery) {
        const marker = join(churnLake, `recovery-${before.generation}`);
        const brokenConfig = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
throw new Error("soak injected recovery failure");
`;
        try {
          await writeFile(config, brokenConfig);
          process.kill(before.pid, "SIGKILL");
          const failed = await until(
            member,
            ({ state }) => state === "failed",
            20_000,
            "failed churn recovery",
          );
          const crashed = failed.transitions.some(
            ({ from, to, event, generation }) =>
              from === "ready" &&
              to === "recovering" &&
              event === "EXIT" &&
              generation === before.generation,
          );
          const replacement = failed.transitions.findLast(
            ({ from, event }) => from === "recovering" && event === "SPAWNED",
          );
          assert.equal(
            failed.recoveries,
            before.recoveries + 1,
            "churn did not attempt exactly one automatic recovery",
          );
          assert.equal(failed.pid, null, "failed churn runner is still registered with a PID");
          assert.ok(
            crashed &&
              replacement !== undefined &&
              replacement.generation !== null &&
              replacement.generation !== before.generation,
            "no automatic replacement generation observed",
          );
          assert.equal(
            failed.lastExit?.generation,
            replacement.generation,
            "failed exit was not from the recovery runner",
          );
          assert.ok(
            z.coerce
              .number()
              .int()
              .positive()
              .parse(await readFile(marker, "utf8")) !== before.pid,
            "injected failure did not execute in a new runner",
          );
          const status = await wire("lake-status", churnLake, {});
          assert.ok(
            !status.ok && status.error.message.includes("unknown workspace"),
            "failed churn runner is still published",
          );
          stats.failedRecoveries++;
          await probe();
        } finally {
          await writeFile(config, healthyConfig);
          await lifecycle("start", churnLake);
          await rm(marker, { force: true });
        }
      } else {
        await lifecycle("restart", churnLake);
      }
      const after = await readyMember();
      assert.ok(
        after.pid !== before.pid && after.generation !== before.generation,
        "churn did not replace the runner",
      );
      if (failRecovery) stats.restores++;
      else stats.restarts++;
      await probe();
    }

    await readyMember();
    await probe();
    return {
      stats,
      probe,
      churn,
      stopHeartbeat,
      async finish() {
        await stopHeartbeat();
        const terminal = await until(
          get,
          ({ phase }) => phase === "terminal",
          8_000,
          "clean custody exit",
        );
        assert.deepEqual(
          terminal,
          { ...running, phase: "terminal", exit: { code: 0, signal: null } },
          "custody did not exit cleanly",
        );
        await readOutput();
        assert.ok(
          stoppedLine && partial === "",
          "custody output did not end with a complete stop marker",
        );
        assert.deepEqual(
          await listOwned(),
          [terminal],
          "custody did not retain its terminal ledger record",
        );
        await call("process.acknowledge", ownerLake, { owner, ...selection });
        assert.deepEqual(await listOwned(), [], "custody retained the acknowledged record");
        stats.stopped = true;
      },
    };
  } catch (error) {
    // A launch can reach custody even if its reply is lost. Revoking the lease still stops it.
    await stopHeartbeat();
    throw error;
  }
}

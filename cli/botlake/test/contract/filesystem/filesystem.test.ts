import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { fixtureEnv } from "../../fixtures/home.ts";

const probe = join(import.meta.dir, "probe.ts");
const core = fileURLToPath(new URL("../../../../../packages/core/", import.meta.url));
const zod = fileURLToPath(new URL("../../../../../node_modules/zod/", import.meta.url));

async function makeLake(path: string, afterStall: string) {
  const config = join(path, ".botlake");
  await mkdir(join(config, "node_modules/@botlake"), { recursive: true });
  await symlink(core, join(config, "node_modules/@botlake/core"));
  await symlink(zod, join(config, "node_modules/zod"));
  await writeFile(
    join(config, "lake.ts"),
    `
    import { createLake, defineOp } from "@botlake/core";
    import { z } from "zod";
    export const lake = createLake({ name: "sibling", extensions: [{ name: "probe", activate(ctx) {
      ctx.register(defineOp({ name: "ticks", stream: true, input: z.compile(z.object({})),
        output: z.compile(z.number()), async *handler(_input, _ctx, request) {
          yield 0;
          while (!(await Bun.file(${JSON.stringify(afterStall)}).exists())) {
            request.signal.throwIfAborted();
            await Bun.sleep(5);
          }
          yield 1;
          yield 2;
        },
      }));
    }}]});
  `,
  );
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  const until = performance.now() + 2_000;
  while (!(await check())) {
    if (performance.now() > until) throw new Error(`did not observe ${label}`);
    await Bun.sleep(5);
  }
}

test.each([
  ["path", "close"],
  ["lease", "second-signal"],
  ["lease", "fatal"],
  ["lease", "release"],
])(
  "a stalled %s preserves sibling relay, timers and %s",
  async (mode, ending) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "fs-")));
    const held = join(home, "held");
    const sibling = join(home, "sibling");
    const fifo = join(home, "stall.fifo");
    const socket = join(home, "botlake.sock");
    const afterStall = join(home, "resume-stream");
    await makeLake(sibling, afterStall);
    await mkdir(join(held, ".botlake"), { recursive: true });
    expect(await Bun.spawn(["mkfifo", fifo]).exited).toBe(0);
    const child = Bun.spawn([process.execPath, probe, held, mode], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: fixtureEnv(home, process.env),
      timeout: 8_000,
      killSignal: "SIGKILL",
    });
    let logs = "";
    const readLogs = (async () => {
      for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) logs += chunk;
    })();
    let id = 0;
    const clients = new Set<ReturnType<typeof createConnection>>();
    const connect = () => {
      const client = createConnection(socket);
      clients.add(client);
      client.once("close", () => {
        clients.delete(client);
      });
      return client;
    };
    const request = (operation: string, workspace = "", payload = {}) => {
      const client = connect();
      client.write(
        `${JSON.stringify({ protocol_version: 1, request_id: String(++id), operation, workspace, payload })}\n`,
      );
      return createInterface({ input: client })[Symbol.asyncIterator]();
    };
    try {
      const ready = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      expect((await ready.read()).value).toBe('{"ready":true}\n');
      const started = await request("lake-start", sibling).next();
      expect(JSON.parse(started.value ?? "null")).toMatchObject({ ok: true });
      const stream = request("invoke", "sibling", { name: "ticks", input: {} });
      const opener = await stream.next();
      expect(JSON.parse(opener.value ?? "null")).toMatchObject({ stream: true });
      expect(await stream.next()).toMatchObject({ value: "0", done: false });
      const blocked = request("lake-start", held);
      await waitFor(() => Bun.file(join(home, "stall-entered")).exists(), "the stalled file call");

      // The listener timer is in the supervisor, not the lake that supplies stream items.
      const idle = connect();
      await once(idle, "close");
      // The lake could not have emitted these items before we observed the pending file call.
      await writeFile(afterStall, "");
      expect(await stream.next()).toMatchObject({ value: "1", done: false });
      expect(await stream.next()).toMatchObject({ value: "2", done: false });

      if (ending === "fatal") {
        const lock = join(home, "botlake.lock");
        await rename(lock, `${lock}.old`);
        await writeFile(lock, "replacement");
        const now = performance.now();
        expect(await child.exited).toBe(1);
        expect(performance.now() - now).toBeLessThan(2_000);
        await readLogs;
        expect(logs).toContain("lost the instance lock");
        expect(logs).toContain('"handle":"orphan-witness"');
      } else {
        child.kill("SIGTERM");
        await waitFor(() => logs.includes("supervisor stopping"), "orderly shutdown admission");
        if (mode === "lease") {
          // Shutdown has begun, but has not drained while the lease call owns the lifecycle lock.
          expect(await Promise.race([child.exited, Bun.sleep(100).then(() => "running")])).toBe(
            "running",
          );
          expect(logs).not.toContain("lakes drained and custody stopped");
        }
        if (ending === "release") {
          await writeFile(fifo, "release");
          expect(JSON.parse((await blocked.next()).value ?? "null")).toMatchObject({ ok: false });
        }
        if (ending === "second-signal") {
          const now = performance.now();
          child.kill("SIGTERM");
          expect(await child.exited).toBe(1);
          expect(performance.now() - now).toBeLessThan(250);
          await readLogs;
          expect(logs).toContain("second termination signal; exiting without orderly shutdown");
          expect(logs).toContain('"members":[');
        } else {
          expect(await child.exited).toBe(0);
          await readLogs;
          expect(logs).toContain("lakes drained and custody stopped");
        }
      }
    } finally {
      for (const client of clients) client.destroy();
      child.kill("SIGKILL");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  10_000,
);

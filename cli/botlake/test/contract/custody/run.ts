import assert from "node:assert/strict";
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildRust, compileNativeBun } from "../../../../../scripts/build-cli.ts";
// From the repo root (also runnable in a non-root Linux arm64 --init container):
// qlock exec --lock /tmp/agent-cpu.lock -w 900 -- bun cli/botlake/test/contract/custody/run.ts
// Requires pinned Bun and Rust, cc and mkfifo; allow at least 512 PIDs and 1024 fds.
// Use a short TMPDIR (e.g. /tmp) if the diagnostics socket would exceed sun_path.
import { fixtureEnv } from "../../fixtures/home.ts";
import { gatePath, isObject, outputRoot, until } from "./support.ts";

assert.ok(
  process.platform === "darwin" || process.platform === "linux",
  "requires Darwin or Linux",
);
const root = resolve(import.meta.dirname, "../../../../..");
const pinned = /^bun = "([^"]+)"/mu.exec(readFileSync(join(root, "mise.toml"), "utf8"))?.[1];
assert.equal(Bun.version, pinned, "run with the repository's pinned Bun");
const scratch = await realpath(await mkdtemp(join(tmpdir(), "custody-")));
try {
  const fixture = join(scratch, "custody-child");
  checked([
    "cc",
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    join(import.meta.dirname, "child.c"),
    "-o",
    fixture,
  ]);
  const { addon } = await buildRust([
    "--release",
    "--target-dir",
    join(scratch, "target"),
    "--features",
    "botlake-node/panic-probe",
  ]);
  const binary = join(scratch, "custody-probe");
  const entry = join(import.meta.dirname, "probe.ts");
  // Bun starts the first entry; bundle the second so new Worker(URL) works
  // without accessing the checkout.
  await compileNativeBun([entry, join(import.meta.dirname, "worker.ts")], binary, addon);

  const stage = join(scratch, "source-addon");
  await mkdir(stage);
  await copyFile(addon, join(stage, "botlake-native.node"));
  await verify("source", [process.execPath, entry], fixture, { NODE_PATH: stage });
  // The compiled probe is run without a staged addon, NODE_PATH, or the checkout as its cwd.
  await rm(stage, { recursive: true });
  await verify("compiled", [binary], fixture, {});
} finally {
  await rm(scratch, { recursive: true, force: true });
}

function checked(argv: string[]): void {
  const result = Bun.spawnSync(argv, { stdout: "inherit", stderr: "inherit" });
  assert.equal(result.exitCode, 0, `${argv.join(" ")} failed`);
}

async function verify(
  mode: string,
  command: string[],
  fixture: string,
  extraEnv: Record<string, string>,
) {
  console.log(`${mode}: Bun ${Bun.version}, ${process.platform}-${process.arch}`);
  const home = join(scratch, `${mode}-home`);
  const tmp = join(home, "tmp");
  await mkdir(tmp, { recursive: true });
  const env = fixtureEnv(join(home, ".botlake"), {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    CUSTODY_CONTRACT_OMITTED: "ambient; must not leak",
    // In particular, BUN_FEATURE_FLAG_NO_ORPHANS is not inherited.
    ...extraEnv,
  });
  for (const reader of ["closed", "stalled"] as const)
    // Place the real supervisor socket directly under scratch, not under the suite home.
    await verifyDiagnostics(
      command,
      env,
      join(scratch, `${mode[0]}-${reader[0]}`),
      fixture,
      reader,
    );
  await withGate(join(home, "suite"), async (dir) => {
    assert.equal(await run("suite", dir, 60_000), "custody suite passed");
  });
  await withGate(join(home, "leave-child"), async (dir, writer) => {
    console.log("  natural parent exit with a live custody child and no shutdown");
    const stdout = await run("leave-child", dir, 8000);
    assert.match(stdout, /\/stdout\.log$/u);
    assert.ok(stdout.startsWith(`${outputRoot(dir)}/`), "expected private custody log path");
    // The parent is already gone. A fresh reply proves its child stayed alive
    // and that the runner is releasing only the fixture started by this case.
    assert.equal(writeSync(writer, "!"), 1);
    await until("child reply after parent exit", () =>
      readFileSync(stdout, "utf8").endsWith("\nalive\n") ? true : undefined,
    );
  });

  async function run(scenario: string, dir: string, timeout: number): Promise<string> {
    const child = Bun.spawn([...command, scenario, dir, fixture], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      timeout,
      killSignal: "SIGKILL",
    });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    assert.equal(code, 0, `${mode}/${scenario}: exit ${code}, signal ${String(child.signalCode)}`);
    return out.trim();
  }
}

async function withGate(dir: string, use: (dir: string, writer: number) => Promise<void>) {
  mkdirSync(dir);
  const gate = gatePath(dir);
  checked(["mkfifo", "-m", "600", gate]);
  // Bootstrap the writer without relying on unspecified O_RDWR FIFO open
  // behaviour. After this, only the runner holds a writer. Its close releases
  // every fixture even when the suite crashed or the watchdog killed it.
  const reader = openSync(gate, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = (() => {
    try {
      return openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK);
    } finally {
      closeSync(reader);
    }
  })();
  try {
    await use(dir, writer);
  } finally {
    closeSync(writer);
  }
}

async function verifyDiagnostics(
  command: string[],
  env: Record<string, string>,
  dir: string,
  fixture: string,
  mode: "closed" | "stalled",
) {
  console.log(`  native diagnostics with a ${mode} stderr reader`);
  mkdirSync(dir);
  const fifo = join(dir, "stderr");
  checked(["mkfifo", "-m", "600", fifo]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const stderr = openSync(fifo, constants.O_WRONLY);
  try {
    if (mode === "closed") closeSync(reader);
    else fillPipe(fifo);
    const child = Bun.spawn([...command, "diagnostics", dir, fixture], {
      cwd: dir,
      env: fixtureEnv(dir, env),
      stdin: "ignore",
      stdout: "pipe",
      stderr,
      timeout: 8000,
      killSignal: "SIGKILL",
    });
    const stdout = child.stdout.getReader();
    try {
      const ready = await stdout.read();
      assert.equal(new TextDecoder().decode(ready.value), '{"ready":true}\n');
      const inspected = await request(dir, "inspect");
      assert.ok(isObject(inspected));
      const { ok, result } = inspected;
      assert.equal(ok, true);
      assert.ok(isObject(result));
      const { native } = result;
      assert.ok(isObject(native));
      const { panics, lastPanicLocation, exitNoticePanics, lastExitNoticePanicPid } = native;
      assert.equal(panics, 3);
      assert.ok(typeof lastPanicLocation === "string");
      assert.match(lastPanicLocation, /jobs_probe\.rs:\d+:\d+$/u);
      assert.equal(exitNoticePanics, 1);
      assert.ok(typeof lastExitNoticePanicPid === "number" && lastExitNoticePanicPid > 0);
      assert.deepEqual(native["jobReclaimUnscheduled"], {
        count: 0,
        lastPid: null,
        lastError: null,
      });
      assert.deepEqual(native["jobReclaimPanics"], { count: 1, lastPid: 103, lastError: null });
      for (const [kind, pid, errno] of [
        ["jobKillFailures", 101, 1],
        ["jobExitCheckFailures", 101, 10],
        ["jobReapFailures", 102, 10],
      ] as const) {
        const fault: unknown = native[kind];
        assert.ok(isObject(fault));
        const { count, lastPid, lastError } = fault;
        assert.equal(count, 1);
        assert.equal(lastPid, pid);
        assert.ok(typeof lastError === "string");
        assert.match(lastError, new RegExp(`\\(os error ${errno}\\)$`, "u"));
      }
      assert.doesNotMatch(JSON.stringify(native), /deliberate|injected/u);
      const status = await request(dir, "status");
      assert.ok(isObject(status) && status["ok"] === true && isObject(status["result"]));
      assert.ok(!("native" in status["result"]), "status must keep the released shape");
      const stopped = await request(dir, "stop");
      assert.deepEqual(stopped, { ok: true, result: { stopping: true } });
      assert.equal(await child.exited, 0, `supervisor signal: ${String(child.signalCode)}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
      stdout.releaseLock();
    }
  } finally {
    closeSync(stderr);
    if (mode === "stalled") closeSync(reader);
  }
}

function fillPipe(fifo: string) {
  // Fill through another open file description; the child inherits a blocking fd.
  const nonblocking = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    const chunk = Buffer.alloc(4096);
    for (const size of [chunk.length, 1]) {
      try {
        for (;;) writeSync(nonblocking, chunk, 0, size);
      } catch (error) {
        if (!isObject(error) || error["code"] !== "EAGAIN") throw error;
      }
    }
  } finally {
    closeSync(nonblocking);
  }
}

async function request(dir: string, operation: string): Promise<unknown> {
  const socket = createConnection(join(dir, "botlake.sock"));
  try {
    socket.write(`${JSON.stringify({ protocol_version: 1, request_id: operation, operation })}\n`);
    const chunks: Buffer[] = [];
    for await (const data of socket) {
      assert.ok(Buffer.isBuffer(data));
      chunks.push(data);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    socket.destroy();
  }
}

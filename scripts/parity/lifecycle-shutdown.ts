import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  call,
  controls,
  createLake,
  events,
  isOk,
  open,
  release,
  runnerPid,
  start,
  until,
} from "./lifecycle-fixture.ts";
import type { Host, Trace } from "./trace.ts";

const readyLine = '{"ready":true}\n';
// Eight lock-watchdog ticks and well under the ten-second lake drain deadline.
const observationMs = 2000;

async function withDaemon(
  host: Host,
  name: string,
  run: (daemon: ReturnType<typeof spawnDaemon>) => Promise<void>,
  watchdogValue?: string,
) {
  const home = join(host.dir, name);
  await mkdir(home, { mode: 0o700 });
  const daemon = spawnDaemon(host, home, watchdogValue);
  try {
    await run(daemon);
  } finally {
    if (daemon.running()) daemon.child.kill("SIGKILL");
    await daemon.child.exited;
  }
}

function spawnDaemon(host: Host, home: string, watchdogValue?: string) {
  const stdout = Bun.file(join(home, "stdout"));
  const stderr = Bun.file(join(home, "stderr"));
  const child = Bun.spawn([host.supervisorBin, "start"], {
    env: { ...host.env, BL_HOME: home, BUN_FEATURE_FLAG_NO_ORPHANS: watchdogValue },
    cwd: host.dir,
    stdin: "ignore",
    stdout,
    stderr,
  });
  const running = () => child.exitCode === null && child.signalCode === null;
  async function startup() {
    return until("daemon ready line or exit", async () => {
      const output = await stdout.text();
      if (output === readyLine) return true;
      if (!running()) {
        // A concurrent exit can follow the first read; use the final stdout bytes.
        const final = await stdout.text();
        assert.ok(final === "" || final === readyLine, `Unexpected startup stdout: ${final}`);
        return final === readyLine;
      }
      assert.ok(readyLine.startsWith(output), `Unexpected startup stdout: ${output}`);
      return null;
    });
  }
  async function exitedWithin(ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        child.exited.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function expectExit(code: number) {
    assert.ok(await exitedWithin(5000), `Daemon did not exit; stderr: ${await stderr.text()}`);
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, code, await stderr.text());
  }
  async function stop() {
    assert.ok(isOk(await call(home, "stop")));
    await expectExit(0);
  }
  return { child, home, stderr, running, startup, exitedWithin, expectExit, stop };
}

async function replacedLock(host: Host, trace: Trace) {
  await withDaemon(host, "lock-replaced", async (daemon) => {
    assert.ok(await daemon.startup(), await daemon.stderr.text());
    const lock = join(daemon.home, "botlake.lock");
    const socket = join(daemon.home, "botlake.sock");
    const before = await lstat(socket, { bigint: true });
    assert.ok(before.isSocket());
    const heldLock = await lstat(lock, { bigint: true });
    const staged = `${lock}.next`;
    await writeFile(staged, "replacement\n", { flag: "wx" });
    // Replace the inode without a missing-path interval the watchdog could mistake for the test.
    await rename(staged, lock);
    const replacement = await lstat(lock, { bigint: true });
    assert.notEqual(replacement.ino, heldLock.ino);

    const remainedReady = !(await daemon.exitedWithin(observationMs));
    if (!remainedReady) {
      await daemon.expectExit(1);
      const diagnostics = await daemon.stderr.text();
      assert.match(diagnostics, /supervisor failed; exiting without draining lakes/u);
      assert.match(diagnostics, /lost the instance lock/u);
    } else {
      assert.ok(isOk(await call(daemon.home, "status")));
    }
    const after = await lstat(socket, { bigint: true });
    assert.ok(after.isSocket());
    assert.equal(after.ino, before.ino);
    assert.equal(after.dev, before.dev);
    assert.equal((await lstat(lock, { bigint: true })).ino, replacement.ino);
    assert.equal(await readFile(lock, "utf8"), "replacement\n");
    if (remainedReady) await daemon.stop();
    trace.add("lock-replaced", { remainedReady });
  });
}

async function orphanWatchdog(host: Host, trace: Trace) {
  await withDaemon(
    host,
    "orphan-watchdog-set",
    async (daemon) => {
      const started = await daemon.startup();
      if (started) {
        assert.ok(isOk(await call(daemon.home, "status")));
        await daemon.stop();
      } else {
        await daemon.expectExit(1);
        assert.match(await daemon.stderr.text(), /BUN_FEATURE_FLAG_NO_ORPHANS is defined/u);
        await assert.rejects(lstat(join(daemon.home, "botlake.lock")), { code: "ENOENT" });
        await assert.rejects(lstat(join(daemon.home, "botlake.sock")), { code: "ENOENT" });
      }
      trace.add("orphan-watchdog-set", { started });
    },
    // Presence alone must suffice, including the empty value.
    "",
  );
}

// After an intentional hard supervisor exit there is no parent left to reap this runner.
// A minimal Linux container init can leave it as a zombie; that is an exited runner,
// not a live one holding the lease. Other parity cases require an actual reap.
function abandonedRunnerExited(pid: number) {
  const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(ps.stderr.toString(), "");
  assert.ok(ps.exitCode === 0 || ps.exitCode === 1);
  return ps.exitCode === 1 || ps.stdout.toString().trim().startsWith("Z");
}

async function secondSignal(host: Host, trace: Trace) {
  await withDaemon(host, "second-signal", async (daemon) => {
    assert.ok(await daemon.startup(), await daemon.stderr.text());
    const name = "held-drain";
    const workspace = await createLake(host, name);
    await start(daemon.home, workspace);
    const pid = await runnerPid(daemon.home, name);
    let drainSeen = false;
    let exitedAtOnce: boolean;
    try {
      // This synthetic stream keeps the runner's drain open until the release file exists.
      const held = open(
        daemon.home,
        "invoke",
        "second-signal-held",
        name,
        '{"name":"held-stream"}',
      );
      await held.waitForLines(2);
      daemon.child.kill("SIGTERM");
      await until("runner's drain marker", async () =>
        controls(await events(workspace)).find((event) => event.kind === "drain"),
      );
      drainSeen = true;
      assert.ok(
        daemon.running(),
        `Daemon exited before second signal: ${await daemon.stderr.text()}`,
      );
      daemon.child.kill("SIGINT");
      exitedAtOnce = await daemon.exitedWithin(observationMs);
    } finally {
      let cleanupIssued = false;
      try {
        await release(workspace);
        // A failure before the drain marker may leave the runner serving, not gated.
        if (!drainSeen && daemon.running()) await daemon.stop();
        cleanupIssued = true;
      } finally {
        // Close the control pipe by killing only our directly owned daemon if cleanup fails.
        if (!cleanupIssued && daemon.running()) daemon.child.kill("SIGKILL");
        await until("held runner exit after release", () =>
          abandonedRunnerExited(pid) ? true : null,
        );
      }
    }
    if (exitedAtOnce) {
      await daemon.expectExit(1);
      const event = z.object({
        message: z.literal("second termination signal; exiting without orderly shutdown"),
        signal: z.literal("SIGINT"),
        members: z.tuple([z.object({ path: z.literal(workspace), state: z.literal("draining") })]),
      });
      const logs = await daemon.stderr.text();
      assert.ok(
        logs
          .trimEnd()
          .split("\n")
          .some((line) => event.safeParse(JSON.parse(line)).success),
        logs,
      );
      assert.ok((await lstat(join(daemon.home, "botlake.sock"))).isSocket());
    } else {
      await daemon.expectExit(0);
      await assert.rejects(lstat(join(daemon.home, "botlake.sock")), { code: "ENOENT" });
    }
    trace.add("second-signal", { exitedAtOnce });
  });
}

export async function capture(host: Host, trace: Trace): Promise<void> {
  await replacedLock(host, trace);
  await orphanWatchdog(host, trace);
  await secondSignal(host, trace);
}

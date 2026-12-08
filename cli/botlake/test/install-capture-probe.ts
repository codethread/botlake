// Run with the production compiled addon, not a substitute JobsPort or an installed supervisor.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Exit, Fiber, Layer, Result } from "effect";

import { filesystemLayer } from "../src/adapters/filesystem.ts";
import { installJobsLayer } from "../src/adapters/install-jobs.ts";
import { nativeJobsLayer } from "../src/adapters/jobs.ts";
import { supervisorEnvLayer } from "../src/adapters/supervisor-env.ts";
import { CapturedJobs } from "../src/ports/jobs.ts";

const root = process.argv[2];
assert.ok(root !== undefined);
const adapters = Layer.mergeAll(
  nativeJobsLayer,
  supervisorEnvLayer({ PATH: join(root, "bin") }),
  filesystemLayer,
);
const jobs = Effect.runSync(
  Effect.provide(CapturedJobs, installJobsLayer.pipe(Layer.provide(adapters))),
);
const cwd = join(root, ".botlake");
const limit = 1024 * 1024;
const run = (mode: string, timeoutMs = 10_000, status = "0", dir = cwd) =>
  jobs.run(
    {
      argv: ["bun", "install", "--no-progress"],
      cwd: dir,
      stdin: new Uint8Array(),
      timeoutMs,
      env: { PATH: "/caller-path-only", CAPTURE_CASE: mode, STATUS: status },
    },
    (error) => assert.fail(`unexpected uncertain job exit: ${error.message}`),
  );

assert.deepEqual(await Effect.runPromise(run("order")), {
  exit: Result.succeed({ code: 17, killed: false }),
  output: "one\ntwo\nthree\n",
});
assert.deepEqual(await Effect.runPromise(run("late")), {
  exit: Result.succeed({ code: 0, killed: false }),
  output: "leader\nlate\n",
});
const openFds = () =>
  readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
/**
 * The count once it has stopped moving. A descriptor of the case before may close a moment later;
 * a baseline taken first then reads one too high and the final comparison fails with no leak.
 */
async function fdCount(): Promise<number> {
  let count = openFds();
  for (let steady = 0; steady < 5;) {
    await Bun.sleep(20);
    const now = openFds();
    steady = now === count ? steady + 1 : 0;
    count = now;
  }
  return count;
}
const baseline = await fdCount();

const flood = join(cwd, "flood.txt");
const exact = "X".repeat(limit - "prefix\nlast diagnostic\n".length);
await Bun.write(flood, exact);
assert.equal((await Effect.runPromise(run("flood"))).output, `prefix\n${exact}last diagnostic\n`);

const floodOutput = `${"a".repeat(256 * 1024 - "prefix\n".length - 1)}${"🚀".repeat(limit)}`;
await Bun.write(flood, floodOutput);
const heavy = await Effect.runPromise(run("flood"));
assert.deepEqual(heavy.exit, Result.succeed({ code: 0, killed: false }));
assert.ok(heavy.output.startsWith("prefix\naaa"));
assert.ok(heavy.output.endsWith("🚀last diagnostic\n"));
assert.ok(!heavy.output.includes("\uFFFD"));
const omitted = /\n\[botlake: install output truncated; omitted (\d+) bytes\]\n/u.exec(
  heavy.output,
);
assert.ok(omitted !== null);
assert.equal(
  Buffer.byteLength(heavy.output.replace(omitted[0], "")) + Number(omitted[1]),
  Buffer.byteLength(`prefix\n${floodOutput}last diagnostic\n`),
);
assert.ok(Buffer.byteLength(heavy.output) <= limit);

await Bun.write(flood, Buffer.alloc(400 * 1024, 255));
const binary = await Effect.runPromise(run("flood"));
assert.ok(Buffer.byteLength(binary.output) <= limit);
assert.ok(binary.output.includes("install output truncated"));
assert.ok(binary.output.endsWith("last diagnostic\n"));

for (const status of ["0", "17"]) {
  const since = performance.now();
  try {
    const lingering = await Effect.runPromise(run("linger", 10_000, status));
    assert.ok(performance.now() - since >= 1900 && performance.now() - since < 6000);
    assert.equal(lingering.output, "partial\n");
    if (status === "0") {
      assert.ok(Result.isFailure(lingering.exit));
      assert.equal(lingering.exit.failure.message, "exec: WaitDelay expired before I/O complete");
    } else {
      assert.deepEqual(lingering.exit, Result.succeed({ code: 17, killed: false }));
    }
    // The next pipe can immediately reuse the cancelled reader's fd number, while the
    // earlier descendant still has its writer open.
    assert.equal((await Effect.runPromise(run("order"))).output, "one\ntwo\nthree\n");
  } finally {
    await Bun.write(join(cwd, `release-${status}`), "");
  }
}

const pidPath = join(cwd, "leader.pid");
const deadline = await Effect.runPromise(run("deadline", 500));
assert.ok(Result.isSuccess(deadline.exit));
assert.equal(deadline.exit.success.killed, true);
assert.ok(deadline.output.startsWith("running\n"));
await assertGone();
await rm(pidPath);

const fiber = Effect.runFork(run("interrupt"));
const waitUntil = performance.now() + 3000;
try {
  while (!(await Bun.file(pidPath).exists())) {
    assert.ok(performance.now() < waitUntil, "interrupt fixture didn't start");
    await Bun.sleep(10);
  }
} finally {
  await Effect.runPromise(Fiber.interrupt(fiber));
}
assert.ok(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(fiber))));
await assertGone();

async function assertGone() {
  const pid = Number(await readFile(pidPath, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

const missing = await Effect.runPromise(run("order", 1000, "0", join(cwd, "missing")));
assert.ok(Result.isFailure(missing.exit));
assert.equal(missing.output, "");
assert.equal(await fdCount(), baseline);

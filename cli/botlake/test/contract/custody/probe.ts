import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { loadNative, type NativeCustody } from "../../../src/adapters/native.ts";
import { start as startSupervisor } from "../../../src/entrypoints/start.ts";
import {
  decode,
  encode,
  gatePath,
  gone,
  isObject,
  launchPayload,
  outputRoot,
  owner,
  ready,
  record,
  request,
  until,
} from "./support.ts";

const [scenario, scratch, fixture] = process.argv.slice(2);
assert.ok(
  scenario === "suite" || scenario === "leave-child" || scenario === "diagnostics",
  "expected contract scenario",
);
assert.ok(scratch !== undefined && fixture !== undefined, "expected scratch dir and fixture path");
const native = loadNative();
const heldArgv = [fixture, "gate", gatePath(scratch)];
const resistedArgv = [fixture, "resist", gatePath(scratch)];
const quietCount = 240;

if (scenario === "diagnostics") {
  await panic();
  assert.ok(hasPanicProbe(native), "addon built without the diagnostic probes");
  await native.panicRecipientProbe(scratch);
  native.jobReclaimProbe();
  await until("detached job faults", () => {
    const { jobReclaimPanics, jobExitCheckFailures, jobReapFailures } = native.nativeDiagnostics();
    return jobReclaimPanics.count === 1 &&
      jobExitCheckFailures.count === 1 &&
      jobReapFailures.count === 1
      ? true
      : undefined;
  });
  assert.equal(await startSupervisor(), 0);
} else {
  await custodyScenario(scenario, scratch, fixture);
}

async function custodyScenario(mode: "suite" | "leave-child", dir: string, childPath: string) {
  const custody = await native.openCustody(outputRoot(dir));
  if (mode === "leave-child") {
    const child = record(await request(custody, "launch", launchPayload("orphan", heldArgv, dir)));
    const pid = await ready(child.stdout);
    assert.deepEqual(await custody.sealAndListLive(), [
      {
        handle: child.handle,
        owner,
        key: "orphan",
        pid,
        pgid: pid,
        stdoutPath: child.stdout,
        stderrPath: child.stderr,
      },
    ]);
    await assert.rejects(
      request(custody, "launch", launchPayload("after-census", heldArgv, dir)),
      /closed/u,
    );
    console.log(child.stdout);
    // Fall off the end without shutdown or process.exit(). The outer runner must
    // observe the parent exit naturally and then get a fresh reply from the child.
  } else {
    await suite(dir, childPath, custody);
  }
}

async function suite(dir: string, childPath: string, service: NativeCustody) {
  console.error("  lifecycle, invalid requests and unread stdin");
  try {
    await lifecycle(dir, service);
    console.error("  launch environment and async panic");
    await environment(dir, childPath, service);
    await panic();
    console.error("  owned job fd mappings, deadline and cancellation");
    await ownedJobs(dir, childPath);
    console.error(`  ${quietCount} quiet children, threads and sibling latency`);
    const quiet = await saturation(dir, service);
    await service.shutdown();
    assert.deepEqual(await service.activeProcesses(), []);
    await Promise.all(quiet.map((pid) => gone(pid)));
    await assert.rejects(
      request(service, "launch", launchPayload("closed", heldArgv, dir)),
      /closed/u,
    );
  } finally {
    await service.shutdown();
  }
  console.error("  Worker termination with native cancel pending");
  await workerTeardown(dir, childPath);
  assert.equal(await service.fault(), null, "Worker teardown faulted the sibling instance");
  console.log("custody suite passed");
}

async function lifecycle(dir: string, service: NativeCustody) {
  assert.equal(await service.fault(), null);
  // Shared storage has no single-threaded snapshot at the N-API boundary.
  assert.throws(
    () => service.request("process.get", new Uint8Array(new SharedArrayBuffer(1)), {}),
    /unshared storage/u,
  );
  const file = join(dir, "not-a-directory");
  writeFileSync(file, "occupied");
  await assert.rejects(native.openCustody(file), /create custody output root/u);
  await assert.rejects(service.request("process.get", new Uint8Array([0x7b]), {}), /EOF/u);
  await assert.rejects(request(service, "no-such-operation", {}), /unknown process operation/u);

  const payload = launchPayload("large-stdin", heldArgv, dir, "x".repeat(8 * 1024 * 1024));
  const started = record(await request(service, "launch", payload));
  assert.equal(started.phase, "starting");
  const pid = await ready(started.stdout);
  const { handle } = started;
  const address = { owner, handle };
  const running = await request(service, "get", { handle });
  assert.equal(record(running).phase, "running");
  assert.deepEqual(await service.activeProcesses(), [{ handle, owner, key: payload.key }]);
  assert.deepEqual(await request(service, "list-owned", { owner }), [running]);
  assert.deepEqual(await request(service, "launch", payload), running);
  await assert.rejects(
    request(service, "launch", launchPayload(payload.key, heldArgv, dir)),
    /different launch spec/u,
  );
  await assert.rejects(request(service, "acknowledge", address), /not terminal/u);
  await assert.rejects(
    request(service, "cancel", { ...address, owner: "wrong owner" }),
    /different owner/u,
  );

  const terminal = await request(service, "cancel", address);
  assert.equal(record(terminal).phase, "terminal");
  assert.deepEqual(record(terminal).cancellation, {
    reason: "cancelled by owner",
    stop: "graceful",
    observed_exit: { code: -1, signal: "terminated" },
  });
  assert.deepEqual(await request(service, "cancel", address), terminal);
  await gone(pid);
  assert.deepEqual(await request(service, "acknowledge", address), { acknowledged: true });
  assert.ok(
    !existsSync(started.stdout) && !existsSync(started.stderr),
    "ack must remove output refs",
  );
  await assert.rejects(request(service, "get", { handle }), /unknown custody handle/u);
  await assert.rejects(request(service, "launch", payload), /already acknowledged/u);
}

async function environment(dir: string, childPath: string, service: NativeCustody) {
  // Only this explicit PATH can resolve the fixture's bare name. Neither the
  // ambient variable nor the later mutations may reach the child.
  const env = explicitEnv(childPath);
  const payload = launchPayload("explicit-env", [basename(childPath), "report"], dir);
  const bytes = encode({
    ...payload,
    launch_spec: { ...payload.launch_spec, env: { CUSTODY_CONTRACT_OVERRIDE: "launch override" } },
  });
  const reply = service.request("process.launch", bytes, env);
  bytes.fill(0);
  env.PATH = "/nonexistent";
  env.CUSTODY_CONTRACT_VALUE = "late mutation";
  const child = record(decode(await reply));
  const terminal = await until("natural custody exit", async () => {
    const result = record(await request(service, "get", { handle: child.handle }));
    return result.phase === "terminal" ? result : undefined;
  });
  assert.deepEqual(terminal.exit, { code: 37, signal: null });
  assert.equal(await Bun.file(child.stdout).text(), `${dir}\nexplicit λ\nlaunch override\n`);
  assert.equal(await Bun.file(child.stderr).text(), "diagnostic\n");
  const program = "./missing-program";
  const missing = record(
    await request(service, "launch", launchPayload("missing", [program], dir)),
  );
  assert.equal(missing.phase, "terminal");
  assert.ok(isObject(missing.launchFailure));
  const message = missing.launchFailure["message"];
  assert.ok(typeof message === "string" && message.includes(program));
}

function explicitEnv(childPath: string) {
  return {
    PATH: dirname(childPath),
    CUSTODY_CONTRACT_VALUE: "explicit λ",
    CUSTODY_CONTRACT_OVERRIDE: "base",
  };
}

function hasPanicProbe(value: object): value is {
  panicAsyncProbe(): Promise<void>;
  panicRecipientProbe(cwd: string): Promise<void>;
  jobReclaimProbe(): void;
  completedRepliesProbe(): number;
} {
  return (
    "panicAsyncProbe" in value &&
    typeof value.panicAsyncProbe === "function" &&
    "panicRecipientProbe" in value &&
    typeof value.panicRecipientProbe === "function" &&
    "jobReclaimProbe" in value &&
    typeof value.jobReclaimProbe === "function" &&
    "completedRepliesProbe" in value &&
    typeof value.completedRepliesProbe === "function"
  );
}

async function panic() {
  assert.ok(hasPanicProbe(native), "addon built without the async panic probe");
  const pending = native.panicAsyncProbe();
  assert.ok(pending instanceof Promise, "the panic must be asynchronous");
  await assert.rejects(pending, /deliberate.*panic|panic.*deliberate/iu);
  assert.equal(native.timeoutMs("1s"), 1000, "addon unusable after panic");
}

async function ownedJobs(dir: string, childPath: string) {
  const stdout = join(dir, "job.stdout");
  const stderr = join(dir, "job.stderr");
  const extra = join(dir, "job.fd9");
  const out = openSync(stdout, "w");
  const err = openSync(stderr, "w");
  const fd9 = openSync(extra, "w");
  const fds = [
    { source: fd9, target: 9 },
    { source: out, target: 1 },
    { source: err, target: 2 },
  ];
  const stdin = Uint8Array.of(0, 0xc3, 0xbb, 0xff, 0x0a);
  const expected = Buffer.from(stdin);
  const unstarted = native.newJobCancel();
  await assert.rejects(
    native.runOwnedJob(
      {
        argv: [basename(childPath), "echo"],
        cwd: dir,
        env: explicitEnv(childPath),
        stdin,
        timeoutMs: 0,
        fds,
      },
      unstarted,
    ),
    /deadline exceeded before start/u,
  );
  assert.equal(unstarted.started, false);
  const pendingExit = (() => {
    try {
      const pending = native.runOwnedJob(
        {
          argv: [basename(childPath), "echo"],
          cwd: dir,
          env: explicitEnv(childPath),
          stdin,
          timeoutMs: 5000,
          fds,
        },
        native.newJobCancel(),
      );
      for (const fd of [out, err, fd9])
        assert.ok(fstatSync(fd).isFile(), "caller still owns its fd");
      stdin.fill(0);
      return pending;
    } finally {
      // Neither the caller's descriptors nor the JS input need outlive admission.
      for (const fd of [out, err, fd9]) closeSync(fd);
    }
  })();
  const echo = await pendingExit;
  assert.deepEqual([echo.code, echo.signal, echo.killed], [23, undefined, false]);
  assert.equal(readFileSync(stdout, "utf8"), `${dir}\nexplicit λ\nbase\n`);
  assert.equal(readFileSync(stderr, "utf8"), "diagnostic\n");
  assert.deepEqual(readFileSync(extra), expected);

  for (const stop of ["deadline", "cancel"] as const) {
    const log = join(dir, `${stop}.log`);
    const fd = openSync(log, "w");
    try {
      const cancel = native.newJobCancel();
      const start = performance.now();
      let cancelledAt = start;
      const pending = native.runOwnedJob(
        {
          argv: heldArgv,
          cwd: dir,
          env: {},
          stdin: new Uint8Array(),
          timeoutMs: stop === "deadline" ? 1500 : 20_000,
          fds: [
            { source: fd, target: 1 },
            { source: fd, target: 2 },
          ],
        },
        cancel,
      );
      const [pid, exit] = await Promise.all([
        ready(log).then((childPid) => {
          if (stop === "cancel") {
            cancelledAt = performance.now();
            cancel.cancel();
          }
          return childPid;
        }),
        pending,
      ]);
      const elapsed = performance.now() - cancelledAt;
      assert.deepEqual([exit.code, exit.signal, exit.killed], [-1, "killed", true], stop);
      assert.equal(cancel.started, true);
      assert.ok(
        stop === "deadline" ? elapsed >= 1400 && elapsed < 4500 : elapsed < 1000,
        `owned job ${stop} completed in ${elapsed.toFixed(0)}ms`,
      );
      // No effect after the native job has been reaped.
      cancel.cancel();
      await gone(pid);
    } finally {
      closeSync(fd);
    }
  }
}

async function saturation(dir: string, service: NativeCustody): Promise<number[]> {
  const before = threads();
  const active = new Map<string, number>();
  for (let i = 0; i < quietCount; i++) {
    const child = record(
      await request(service, "launch", launchPayload(`quiet-${i}`, heldArgv, dir)),
    );
    active.set(child.handle, await ready(child.stdout));
  }
  assert.equal(active.size, quietCount);
  assert.equal(new Set(active.values()).size, quietCount);
  const after = threads();
  console.error(`    probe threads: ${before} -> ${after}`);
  assert.ok(after - before <= 12, `${quietCount} quiet children created ${after - before} threads`);

  const slow = record(await request(service, "launch", launchPayload("resist", resistedArgv, dir)));
  const slowPid = await ready(slow.stdout);
  const first = active.keys().next().value;
  assert.ok(first !== undefined);
  const start = performance.now();
  let done = false;
  const cancelling = request(service, "cancel", { owner, handle: slow.handle }).then((value) => {
    done = true;
    return value;
  });
  const [cancelled, latency] = await Promise.all([
    cancelling,
    (async () => {
      await termSent(slow.stdout);
      const processes = await service.activeProcesses();
      const sibling = record(await request(service, "get", { handle: first }));
      const elapsed = performance.now() - start;
      assert.equal(sibling.phase, "running");
      assert.ok(!done, "sibling calls stalled until cancellation completed");
      assert.deepEqual(
        new Set(processes.filter((p) => p.handle !== slow.handle).map((p) => p.handle)),
        new Set(active.keys()),
      );
      assert.ok(elapsed < 1000, `quiet children starved sibling calls for ${elapsed.toFixed(0)}ms`);
      return elapsed;
    })(),
  ]);
  console.error(`    active census + sibling get during cancellation: ${latency.toFixed(1)}ms`);
  assert.deepEqual(record(cancelled).cancellation, {
    reason: "cancelled by owner",
    stop: "forced",
    observed_exit: { code: -1, signal: "killed" },
  });
  await gone(slowPid);
  return [...active.values()];
}

function threads(): number {
  if (process.platform === "linux") return readdirSync("/proc/self/task").length;
  assert.equal(process.platform, "darwin");
  const ps = Bun.spawnSync(["/bin/ps", "-M", "-p", String(process.pid)]);
  assert.equal(ps.exitCode, 0, ps.stderr.toString());
  const count = ps.stdout.toString().trimEnd().split("\n").length - 1;
  assert.ok(count > 0, "Darwin ps did not return thread rows");
  return count;
}

async function termSent(stdout: string): Promise<void> {
  await until(`TERM delivered to ${stdout}`, () =>
    readFileSync(stdout, "utf8").includes("\nterm\n") ? true : undefined,
  );
}

async function workerTeardown(dir: string, childPath: string) {
  const worker = new Worker(new URL("./worker.ts", import.meta.url));
  const started = Promise.withResolvers<{ pid: number; stdout: string }>();
  const closed = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  worker.addEventListener(
    "close",
    () => {
      closed.resolve();
    },
    { once: true },
  );
  worker.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (isObject(data) && typeof data["pid"] === "number" && typeof data["stdout"] === "string") {
      started.resolve({ pid: data["pid"], stdout: data["stdout"] });
    } else {
      failure.reject(new Error(`worker sent ${JSON.stringify(data)}`));
    }
  });
  worker.addEventListener("error", (event) => {
    failure.reject(new Error(event.message));
  });
  try {
    worker.postMessage({ scratch: dir, fixture: childPath });
    const { pid, stdout } = await Promise.race([started.promise, failure.promise]);
    await Promise.race([termSent(stdout), failure.promise]);
    // TERM is already delivered and the fixture refuses to exit: this abandons
    // a native operation mid-grace, not a request that hasn't started yet.
    assert.ok(hasPanicProbe(native));
    const before = native.completedRepliesProbe();
    worker.terminate();
    await Promise.race([closed.promise, failure.promise]);
    // The environment is gone before the fixture: native escalation and reap
    // must still take place even though there is no JavaScript reply target.
    process.kill(pid, 0);
    await Promise.race([gone(pid), failure.promise]);
    // No other native requests in flight: the lost Worker’s deferred returned
    // from settlement without touching a dead JS environment.
    await until("abandoned native reply released", () =>
      native.completedRepliesProbe() > before ? true : undefined,
    );
  } finally {
    worker.terminate();
  }
}

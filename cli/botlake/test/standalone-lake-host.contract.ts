import assert from "node:assert/strict";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { Effect, Fiber, Layer, type Scope } from "effect";

import { nativeLeaseLayer } from "../src/adapters/lease.ts";
import { loadNative } from "../src/adapters/native.ts";
import { standaloneLakeHostLayer } from "../src/adapters/standalone-lake-host.ts";
import { supervisorEnvLayer } from "../src/adapters/supervisor-env.ts";
import { LakeHost, type HostedMember } from "../src/ports/lake-host.ts";
// Run via standalone-lake-host-contract.sh; ordinary bun test needs neither Cargo nor a C compiler.
import { fixtureEnv } from "./fixtures/home.ts";
import { hostAdapters } from "./fixtures/host-adapters.ts";

const fixtures = join(import.meta.dirname, "fixtures/lake-host");
const core = resolve(import.meta.dirname, "../../../packages/core");
const captured = { LAKE_HOST_CONTRACT_VALUE: "captured", PATH: "/not-the-supervisors-path" };
const leasePath = (workspace: string) => join(workspace, ".botlake/world.db.botlake.lock");
// Built per launch: scenarios change process.env, which the supervisor environment copies.
function host(home: string, observeReplyBuffer?: (read: () => number) => void) {
  const adapters = Layer.mergeAll(nativeLeaseLayer, hostAdapters, supervisorEnvLayer(process.env));
  const layer = standaloneLakeHostLayer(home, 150, observeReplyBuffer).pipe(
    Layer.provide(adapters),
  );
  return Effect.runSync(Effect.provide(LakeHost, layer));
}
const native = loadNative();
const launch = (home: string, workspace: string) => host(home).start(workspace, captured);

async function leaseIsFree(workspace: string): Promise<boolean> {
  const fd = await native.tryLock(leasePath(workspace));
  if (fd === null) return false;
  closeSync(fd);
  return true;
}

function parentHoldsLease(workspace: string): boolean {
  const lease = statSync(leasePath(workspace));
  for (const name of readdirSync("/dev/fd")) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const fd = fstatSync(Number(name));
      if (fd.dev === lease.dev && fd.ino === lease.ino) return true;
    } catch (error) {
      // Listing /dev/fd can include the directory fd used by readdir, now closed.
      if (!(error instanceof Error && "code" in error && error.code === "EBADF")) throw error;
    }
  }
  return false;
}

function makeWorkspace(workspace: string, runner: "core" | "hoisted" | "fake" | "probe"): string {
  const botlake = join(workspace, ".botlake");
  const modules = join(runner === "hoisted" ? workspace : botlake, "node_modules/@botlake");
  mkdirSync(modules, { recursive: true });
  const installedCore = join(modules, "core");
  if (runner === "core" || runner === "hoisted") {
    mkdirSync(botlake, { recursive: true });
    symlinkSync(core, installedCore, "dir");
    copyFileSync(join(fixtures, "lake.ts"), join(botlake, "lake.ts"));
  } else {
    mkdirSync(join(installedCore, "src/runtime"), { recursive: true });
    const entry = join(installedCore, "src/runtime/runner.ts");
    if (runner === "fake") {
      copyFileSync(join(fixtures, "fake-runner.ts"), entry);
    } else {
      const shadow = join(workspace, "node_modules/@botlake/core/src/runtime");
      mkdirSync(shadow, { recursive: true });
      writeFileSync(join(shadow, "runner.ts"), 'throw new Error("did not choose .botlake");\n');
      writeFileSync(entry, 'throw new Error("did not use the PATH probe");\n');
    }
  }
  return join(installedCore, "src/runtime/runner.ts");
}

function next(member: HostedMember, kind: string) {
  return member.nextReply.pipe(
    Effect.timeout("5 seconds"),
    Effect.map((reply) => {
      assert.ok(reply !== null, `expected ${kind}, got EOF`);
      assert.equal(reply.kind, kind);
      assert.equal(reply.generation, member.generation);
      assert.equal(reply.v, 1);
      return reply;
    }),
  );
}

function runScoped<A, E>(effect: Effect.Effect<A, E, Scope.Scope>) {
  return Effect.runPromise(Effect.scoped(effect.pipe(Effect.timeout("8 seconds"))));
}

function assertReaped(pid: number): void {
  // Unlike successful lock acquisition, ESRCH also rules out an unreaped child.
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function readyReal(member: HostedMember, workspace: string) {
  return Effect.gen(function* () {
    const prepared = yield* next(member, "prepared");
    assert.equal(prepared.wireVersion, 1);
    assert.equal(prepared.name, "lake_host_contract");
    assert.notEqual(prepared.coreVersion, "");
    assert.equal(existsSync(member.socket), false, "socket must not be published before activate");
    yield* member.activate;
    const ready = yield* next(member, "ready");
    assert.ok(ready.info !== undefined);
    assert.equal(readFileSync(join(workspace, ".botlake/started"), "utf8"), "captured");
    assert.equal(statSync(member.socket).isSocket(), true);
  });
}

function realHandshake(home: string, workspace: string) {
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      assert.match(member.generation, /^[a-f0-9]{32}$/u);
      assert.equal(member.socket, join(home, `l-${member.generation.slice(0, 8)}.sock`));
      const runDir = join(home, "lakes", member.generation);
      yield* readyReal(member, workspace);
      assert.equal(statSync(join(runDir, "runtime.log")).mode & 0o777, 0o600);
      assert.equal(parentHoldsLease(workspace), false, "parent still has a lease descriptor");
      assert.equal(
        yield* Effect.promise(() => leaseIsFree(workspace)),
        false,
        "child must hold the lease on fd 4",
      );
      // Abandoning a request waiting on exit must not cancel the member-owned observer.
      const abandoned = yield* Effect.forkChild(member.exited, { startImmediately: true });
      yield* Fiber.interrupt(abandoned);
      yield* member.drain("stop", 25);
      yield* next(member, "stopped");
      const exit = yield* member.exited;
      assert.equal(exit.code, 0);
      assert.equal(exit.signal, null);
      assert.equal(exit.forced, false);
      assert.equal(exit.logPath, null);
      assertReaped(member.pid);
      assert.equal(yield* Effect.promise(() => leaseIsFree(workspace)), true);
      assert.equal(existsSync(runDir), false);
      assert.equal(existsSync(member.socket), false);
      assert.equal(readFileSync(join(workspace, ".botlake/stopped"), "utf8"), "resource stopped\n");
      yield* Effect.flip(member.activate);
      yield* Effect.flip(member.drain("stop", 25));
    }),
  );
}

function competingAndKill(home: string, workspace: string) {
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* readyReal(member, workspace);
      const contender = yield* Effect.scoped(launch(join(home, "other"), workspace)).pipe(
        Effect.flip,
      );
      assert.equal(contender.message, "lake database is already owned by another supervisor");
      assert.equal(parentHoldsLease(workspace), false);
      // This scope started the live fixture above.
      process.kill(member.pid, "SIGKILL");
      const exit = yield* member.exited;
      assert.equal(exit.code, null);
      assert.equal(exit.signal, "SIGKILL");
      assert.equal(exit.forced, false, "the test, not the adapter, sent SIGKILL");
      assertReaped(member.pid);
      assert.equal(
        yield* Effect.promise(() => leaseIsFree(workspace)),
        true,
        "the same lock must be acquirable after SIGKILL",
      );
      assert.equal(existsSync(member.socket), false);
    }),
  );
}

function boundedExit(home: string, workspace: string, phase: "stopped" | "failed" | "eof") {
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* next(member, "prepared");
      assert.equal(yield* Effect.promise(() => leaseIsFree(workspace)), false);
      yield* member.activate;
      if (phase === "stopped") {
        yield* next(member, "ready");
        yield* member.drain("restart", 17);
        yield* next(member, "stopped");
      } else if (phase === "failed") {
        const failed = yield* next(member, "failed");
        assert.equal(failed.phase, "activate");
        assert.ok(failed.error !== undefined);
        const error: unknown = JSON.parse(new TextDecoder().decode(failed.error));
        assert.deepEqual(error, { code: "fixture", message: "fixture failure" });
      } else {
        assert.equal(yield* member.nextReply.pipe(Effect.timeout("2 seconds")), null);
      }
      yield* assertForcedExit(member, workspace, phase);
    }),
  );
}

function assertForcedExit(member: HostedMember, workspace: string, phase?: string) {
  return Effect.gen(function* () {
    const exit = yield* member.exited.pipe(Effect.timeout("2 seconds"));
    assert.equal(exit.forced, true);
    assert.equal(exit.code, null);
    assert.equal(exit.signal, "SIGKILL");
    if (phase !== undefined) assert.equal(exit.phase, phase);
    assert.equal(exit.lease, "available");
    assertReaped(member.pid);
    assert.equal(yield* Effect.promise(() => leaseIsFree(workspace)), true);
    return exit;
  });
}

function lineCap(home: string, workspace: string) {
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* next(member, "prepared");
      yield* member.activate;
      const error = yield* member.nextReply.pipe(Effect.flip, Effect.timeout("2 seconds"));
      assert.match(error.message, /line exceeds 1048576 bytes/u);
      yield* assertForcedExit(member, workspace, "reply-error");
    }),
  );
}

function replyBurst(home: string, workspace: string) {
  let readBuffer: (() => number) | undefined;
  return runScoped(
    Effect.gen(function* () {
      const member = yield* host(home, (read) => {
        readBuffer = read;
      }).start(workspace, captured);
      const read = readBuffer;
      assert.ok(read !== undefined);
      yield* next(member, "prepared");
      yield* member.activate;
      const marker = (name: string) => existsSync(join(workspace, ".botlake", name));
      yield* Effect.promise(() =>
        waitFor("burst to reach the socket", () => marker("burst-started") && read() > 0),
      );
      let peak = 0;
      for (let pause = 0; pause < 10; ++pause) {
        peak = Math.max(peak, read());
        yield* Effect.sleep("20 millis");
      }
      assert.equal(marker("burst-finished"), false, "runner did not backpressure with no reader");
      const decoder = new TextDecoder();
      const padding = "x".repeat(2048);
      for (let index = 0; index < 10_000; ++index) {
        const reply = yield* member.nextReply;
        assert.equal(reply?.kind, "ready");
        assert.equal(reply.generation, member.generation);
        assert.equal(decoder.decode(reply.info), JSON.stringify({ index, padding }));
        peak = Math.max(peak, read());
      }
      assert.equal(yield* member.nextReply, null);
      assert.equal(marker("burst-finished"), true);
      const exit = yield* member.exited;
      assert.equal(exit.forced, false);
      assert.ok(peak < 2 * 1024 * 1024, `supervisor reply bytes peaked at ${peak}`);
      console.log(`reply burst: 10,000 lines, peak ${peak} buffered bytes`);
    }),
  );
}

function drainExitBeforePull(home: string, workspace: string, pull: boolean) {
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* next(member, "prepared");
      yield* member.activate;
      yield* next(member, "ready");
      yield* member.drain("restart", 17);
      yield* member.awaitReaped;
      assert.deepEqual(member.reaped(), { code: 0, signal: null });
      if (pull) yield* next(member, "failed");
      // With no reader the same bounded grace expires, but uncertainty must not discard the log.
      const exit = yield* member.exited.pipe(Effect.timeout("2 seconds"));
      assert.equal(exit.phase, pull ? "failed" : "ready");
      assert.equal(exit.forced, false);
      assert.ok(exit.logPath !== null);
      assert.match(readFileSync(exit.logPath, "utf8"), /^drain failure witness$/mu);
      if (!pull) yield* next(member, "failed");
    }),
  );
}

async function scopeClose(home: string, workspace: string) {
  const member = await runScoped(
    Effect.gen(function* () {
      const started = yield* launch(home, workspace);
      yield* next(started, "prepared");
      assert.equal(yield* Effect.promise(() => leaseIsFree(workspace)), false);
      return started;
    }),
  );
  // Scope close itself must await reap, not just start it.
  assertReaped(member.pid);
  assert.equal(await leaseIsFree(workspace), true);
  const exit = await Effect.runPromise(assertForcedExit(member, workspace));
  assert.ok(exit.logPath !== null);
  assert.match(readFileSync(exit.logPath, "utf8"), /^prepared scope witness$/mu);
}

async function crashLog(home: string, workspace: string) {
  const log = await runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* next(member, "prepared");
      yield* member.activate;
      const exit = yield* member.exited;
      assert.equal(exit.code, 73);
      assert.equal(exit.signal, null);
      assert.equal(exit.forced, false);
      assert.ok(exit.logPath !== null, "unexpected exit must leave a log path");
      assert.equal(existsSync(member.socket), false);
      assert.equal(existsSync(join(home, "lakes", member.generation)), false);
      return exit.logPath;
    }),
  );
  assert.equal(statSync(log).mode & 0o777, 0o600);
  const contents = readFileSync(log, "utf8");
  assert.match(contents, /^stdout before crash$/mu);
  assert.match(contents, /^stderr before crash$/mu);
  return log;
}

async function crashLogRetention(home: string, workspace: string) {
  const oldest = await crashLog(home, workspace);
  const nextThree = [];
  for (let i = 0; i < 3; i++) nextThree.push(await crashLog(home, workspace));
  assert.equal(existsSync(oldest), false, "fourth crash should evict the oldest log");
  for (const log of nextThree) assert.equal(existsSync(log), true, `evicted newer log: ${log}`);
}

function archiveFailure(home: string, workspace: string) {
  // A regular file prevents the adapter from creating the crash archive directory.
  writeFileSync(join(home, "lake-crashes"), "archive obstacle\n");
  return runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      yield* next(member, "prepared");
      yield* member.activate;
      const exit = yield* member.exited;
      assert.equal(exit.code, 73);
      assert.equal(exit.lease, "available");
      assert.ok(typeof exit.artifactError === "string");
      assert.match(exit.artifactError, /\S/u);
      assertReaped(member.pid);
      assert.equal(yield* Effect.promise(() => leaseIsFree(workspace)), true);
      // Unlike clean drain, this member's original control stream was never ended by a caller.
      yield* Effect.flip(member.activate);
      yield* Effect.flip(member.drain("stop", 25));
    }),
  );
}

async function execReport(home: string, workspace: string, runner: string) {
  // The launcher keeps this extra descriptor open in the supervisor.
  assert.equal(fstatSync(9).isCharacterDevice(), true);
  await runScoped(
    Effect.gen(function* () {
      const member = yield* launch(home, workspace);
      const exit = yield* member.exited;
      assert.equal(exit.code, 71, "expected the C bun probe from supervisor PATH");
      assert.ok(exit.logPath !== null);
      const report = readFileSync(exit.logPath, "utf8").split("\n");
      assert.ok(report.includes("fds 0 1 2 3 4"), report.join("\n"));
      assert.ok(report.includes("lease yes"), report.join("\n"));
      for (const signal of ["SIGPIPE", "SIGINT", "SIGTERM", "SIGHUP"]) {
        assert.ok(report.includes(`${signal} default`), report.join("\n"));
      }
      assert.ok(report.includes("blocked"), report.join("\n"));
      // The runner is found under the workspace as given, as Go's lakeRuntimeScript does: the
      // supervisor hands the host a canonical path, and this contract's /tmp one is a link on macOS.
      assert.ok(report.includes(`runner ${runner}`), report.join("\n"));
      assert.ok(report.includes("inherited supervisor-value"), report.join("\n"));
      const launchLine = report.find((line) => line.startsWith("launch "));
      assert.ok(launchLine !== undefined);
      const value: unknown = JSON.parse(launchLine.slice(7));
      assert.deepEqual(value, {
        workspace,
        generation: member.generation,
        socket: member.socket,
        botlakeSocket: join(home, "botlake.sock"),
        env: captured,
      });
    }),
  );
}

function serveUntilKilled(home: string, workspace: string, pidFile: string) {
  // Also exit if the outer watchdog kills the contract process before it can kill us.
  setTimeout(() => process.exit(98), 12_000).unref();
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const member = yield* launch(home, workspace);
        yield* readyReal(member, workspace);
        assert.equal(parentHoldsLease(workspace), false);
        writeFileSync(`${pidFile}.tmp`, String(member.pid));
        renameSync(`${pidFile}.tmp`, pidFile);
        return yield* Effect.never;
      }),
    ),
  );
}

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!(await predicate())) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${label}`);
    await Bun.sleep(20);
  }
}

function runnerExited(pid: number): boolean {
  const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(ps.stderr.toString(), "");
  // A minimal Linux PID 1 may leave an orphan zombie; the old supervisor can no longer reap it.
  return ps.exitCode === 1 || ps.stdout.toString().trim().startsWith("Z");
}

async function parentKill(home: string, workspace: string) {
  const pidFile = join(workspace, "runner.pid");
  const parent = Bun.spawn(
    [process.execPath, import.meta.path, "--parent", home, workspace, pidFile],
    {
      env: process.env,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      killSignal: "SIGKILL",
      timeout: 12_000,
    },
  );
  try {
    await waitFor("supervisor readiness", () => {
      assert.equal(parent.exitCode, null, "test supervisor exited before ready");
      assert.equal(parent.signalCode, null, "test supervisor was signalled before ready");
      return existsSync(pidFile);
    });
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.equal(await leaseIsFree(workspace), false);
    assert.equal(runnerExited(pid), false);
    parent.kill("SIGKILL");
    await parent.exited;
    assert.equal(parent.signalCode, "SIGKILL");
    await waitFor(
      "real runner resource stop, exit and lease release after supervisor loss",
      () =>
        existsSync(join(workspace, ".botlake/stopped")) &&
        runnerExited(pid) &&
        leaseIsFree(workspace),
    );
  } finally {
    parent.kill("SIGKILL");
    await parent.exited;
  }
}

/** The wrapper script's `lh.XXXXXX` scratch directory, or a path beneath it. */
function underScratch(path: string | undefined): path is string {
  return path !== undefined && /\/lh\.[^/]+(?:\/|$)/u.test(path);
}

const [arg, parentHome, parentWorkspace, pidFile] = process.argv.slice(2);
if (arg === "--parent") {
  assert.ok(underScratch(parentHome));
  assert.ok(underScratch(parentWorkspace));
  assert.ok(pidFile === join(parentWorkspace, "runner.pid"));
  await serveUntilKilled(parentHome, parentWorkspace, pidFile);
} else {
  assert.ok(underScratch(arg), "run via standalone-lake-host-contract.sh");
  const scratch = arg;
  const realBin = join(scratch, "real-bin");
  mkdirSync(realBin);
  symlinkSync(process.execPath, join(realBin, "bun"));
  const originalPath = process.env["PATH"];
  assert.ok(originalPath !== undefined && originalPath !== "");
  process.env["PATH"] = `${realBin}:${originalPath}`;
  process.env["LAKE_HOST_CONTRACT_SUPERVISOR"] = "supervisor-value";

  async function scenario(
    name: string,
    runner: Parameters<typeof makeWorkspace>[1],
    check: (home: string, workspace: string, entry: string) => Promise<void>,
  ) {
    const home = join(scratch, name, "home");
    const workspace = join(scratch, name, "workspace");
    const entry = makeWorkspace(workspace, runner);
    mkdirSync(home, { recursive: true });
    Object.assign(process.env, fixtureEnv(home, {}));
    await check(home, workspace, entry);
    console.log(`ok - ${name}`);
  }

  await scenario("handshake-drain", "core", realHandshake);
  await scenario("lease-contention-kill", "core", competingAndKill);
  for (const phase of ["stopped", "failed", "eof"] as const) {
    process.env["LAKE_HOST_CONTRACT_MODE"] = phase;
    await scenario(`${phase}-live`, "fake", (home, workspace) =>
      boundedExit(home, workspace, phase),
    );
  }
  process.env["LAKE_HOST_CONTRACT_MODE"] = "line-cap";
  await scenario("line-cap", "fake", lineCap);
  process.env["LAKE_HOST_CONTRACT_MODE"] = "burst";
  await scenario("paused-reply-burst", "fake", replyBurst);
  process.env["LAKE_HOST_CONTRACT_MODE"] = "failed-drain-exit";
  await scenario("exit-before-reply-pull", "fake", (home, workspace) =>
    drainExitBeforePull(home, workspace, true),
  );
  await scenario("exit-while-replies-unread", "fake", (home, workspace) =>
    drainExitBeforePull(home, workspace, false),
  );
  process.env["LAKE_HOST_CONTRACT_MODE"] = "scope-close";
  await scenario("scope-close", "fake", scopeClose);
  process.env["LAKE_HOST_CONTRACT_MODE"] = "crash";
  await scenario("crash-log", "fake", crashLogRetention);
  await scenario("archive-failure", "fake", archiveFailure);
  delete process.env["LAKE_HOST_CONTRACT_MODE"];
  await scenario("supervisor-kill", "hoisted", parentKill);
  process.env["PATH"] = `${join(scratch, "probe-bin")}:${originalPath}`;
  await scenario("exec-boundary", "probe", execReport);
}

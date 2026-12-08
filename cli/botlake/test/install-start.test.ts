import { expect, test } from "bun:test";

import { Cause, Deferred, Effect, Fiber, Layer } from "effect";
import * as TestClock from "effect/testing/TestClock";

import { CapturedJobs, Jobs } from "../src/ports/jobs.ts";
import { WorkspacePaths } from "../src/ports/workspace-paths.ts";
import { fakeJobs } from "./fakes/jobs.ts";
import { bytes, coreVersion, reply } from "./lake/support.ts";
import { botlakeError, crashed, makeHarness, run, tick, until } from "./supervisor-harness.ts";

const alpha = "/w/alpha";
const alphaMember = { path: alpha, name: "alpha", coreVersion, lakeWireVersion: 1 };
const install = (workspace = alpha, payload = {}) => ({
  operation: "lake-install-start",
  workspace,
  payload,
});
const start = (workspace = alpha) => ({ operation: "lake-start", workspace, payload: {} });

function setup({ output = "", holdCancel = false } = {}) {
  const fake = fakeJobs({ holdCancel });
  const jobs = Layer.effect(
    CapturedJobs,
    Effect.gen(function* () {
      const native = yield* Jobs;
      return CapturedJobs.of({
        run: (spec, observeUncertainExit) =>
          Effect.result(native.run({ ...spec, fds: [] }, observeUncertainExit)).pipe(
            Effect.map((exit) => ({ exit, output })),
          ),
      });
    }),
  ).pipe(Layer.provide(fake.layer));
  return {
    harness: makeHarness(
      Layer.merge(
        jobs,
        Layer.succeed(WorkspacePaths, {
          canonical: (path, cwd) =>
            Effect.succeed(
              path === "/w/alias" || (path === "alias" && cwd === "/w") ? alpha : path,
            ),
        }),
      ),
    ),
    jobs: fake.jobs,
    job: until(() => fake.jobs[0]),
  };
}

test("read EOF during install never hides a job cleanup defect", () =>
  run(() =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<boolean>();
      const defect = new Error("install cleanup defect");
      const h = yield* makeHarness(
        Layer.succeed(CapturedJobs, {
          run: () =>
            Deferred.succeed(started, true).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Effect.die(defect)),
            ),
        }),
      );
      const request = h.call(install());
      yield* Deferred.await(started);
      request.endInput();
      expect(yield* request.finished).toEqual([]);
      const failure = yield* h.supervisor.fatal.pipe(Effect.timeout("100 millis"));
      expect(Cause.squash(failure)).toBe(defect);
    }),
  ));

test("install uses the canonical workspace and only the caller environment, returning raw diagnostics", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup({ output: "out\nerr\n" });
      const h = yield* fixture.harness;
      const env = { CALLER: "kept" };
      const installed = h.call({ ...install("alias", { env }), cwd: "/w" });
      const job = yield* fixture.job;
      expect(job.spec).toMatchObject({
        argv: ["bun", "install", "--no-progress"],
        cwd: "/w/alpha/.botlake",
        stdin: new Uint8Array(),
        timeoutMs: 120_000,
      });
      expect(job.spec.env).toEqual(env);
      job.exit({ code: 0 });
      const runner = yield* h.nextRunner;
      expect(runner.env).toEqual(env);
      yield* h.handshake(runner, alpha);
      expect(yield* installed.finished).toEqual([
        { ok: true, result: alphaMember, diagnostics: "out\nerr\n" },
      ]);
      expect(yield* h.call(install("alpha", { env: { IGNORED: "yes" } })).finished).toEqual([
        { ok: true, result: alphaMember },
      ]);
      expect(fixture.jobs).toHaveLength(1);
    }),
  ));

test("install failure keeps Go's error prefix, exit description and trimmed output without spawning a member", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup({ output: "  out\nerr\n\u0085" });
      const h = yield* fixture.harness;
      const first = h.call(install());
      const job = yield* fixture.job;
      expect(job.spec.env).toEqual({});
      job.exit({ code: 42 });
      expect(yield* first.finished).toEqual([
        botlakeError("bun install in /w/alpha/.botlake failed: exit status 42\nout\nerr"),
      ]);
      const second = h.call(install());
      const later = yield* until(() => fixture.jobs[1]);
      later.exit({ code: -1, signal: "killed", killed: true });
      expect(yield* second.finished).toEqual([
        botlakeError(
          "bun install in /w/alpha/.botlake failed: signal: killed\ncontext deadline exceeded\nout\nerr",
        ),
      ]);
      const third = h.call(install());
      (yield* until(() => fixture.jobs[2])).fail("could not spawn");
      expect(yield* third.finished).toEqual([
        botlakeError("bun install in /w/alpha/.botlake failed: could not spawn\nout\nerr"),
      ]);
      expect(h.custodyEvents).toEqual([]);
      const retry = h.call(install());
      (yield* until(() => fixture.jobs[3])).exit({ code: 0 });
      yield* h.handshake(yield* h.nextRunner, alpha);
      expect(yield* retry.finished).toMatchObject([{ ok: true, result: alphaMember }]);
    }),
  ));

for (const disconnect of [false, true]) {
  test(`a lost install wait fences canonical workspace starts ${disconnect ? "after disconnect" : "on normal failure"}`, () =>
    run((logs) =>
      Effect.gen(function* () {
        const fixture = setup({ holdCancel: true });
        const h = yield* fixture.harness;
        const call = h.call(install("/w/alias"));
        const job = yield* fixture.job;
        const plain = h.call(start());
        const retry = h.call(install("/w/alias"));
        if (disconnect) {
          call.endInput();
          yield* until(() => (job.cancelled ? true : undefined));
        }
        job.failWait("lost wait status");
        expect(yield* call.finished).toEqual(
          disconnect
            ? []
            : [botlakeError("bun install in /w/alpha/.botlake failed: lost wait status\n")],
        );
        const fenced = [
          botlakeError(
            "workspace /w/alpha is fenced until supervisor restart: bun install leader exit was not confirmed: lost wait status",
          ),
        ];
        expect(yield* plain.finished).toEqual(fenced);
        expect(yield* retry.finished).toEqual(fenced);
        expect(yield* h.call(start("/w/alias")).finished).toEqual(fenced);
        expect(fixture.jobs).toHaveLength(1);
        expect(h.custodyEvents).toEqual([]);
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: "install leader exit unconfirmed; workspace starts fenced",
            member: alpha,
            error: "lost wait status",
          }),
        );
        const sibling = h.call(install("/w/beta"));
        (yield* until(() => fixture.jobs[1])).exit({ code: 0 });
        yield* h.handshake(yield* h.nextRunner, "/w/beta");
        expect(yield* sibling.finished).toMatchObject([{ ok: true, result: { path: "/w/beta" } }]);
      }),
    ));
}

test("a successful install still returns diagnostics if the member cannot start", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup({ output: "installed\n" });
      const h = yield* fixture.harness;
      const call = h.call(install());
      (yield* fixture.job).exit({ code: 0 });
      const runner = yield* h.nextRunner;
      yield* runner.reply(
        reply({
          kind: "failed",
          generation: runner.generation,
          phase: "prepare",
          error: bytes('"bad config"'),
        }),
      );
      expect(yield* call.finished).toEqual([
        { ...botlakeError('lake prepare failed: "bad config"'), diagnostics: "installed\n" },
      ]);
    }),
  ));

test("plain start and concurrent install-start both wait on the canonical workspace through publication", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const first = h.call(install("/w/alias", { env: { FIRST: "yes" } }));
      const job = yield* fixture.job;
      // Half-close is not cancellation for plain start.
      const plain = h.call(start(), "EOF");
      const second = h.call(install());
      yield* tick;
      expect(h.custodyEvents).toEqual([]);
      expect(fixture.jobs).toHaveLength(1);
      job.exit({ code: 0 });
      const runner = yield* h.nextRunner;
      expect(runner.env).toEqual({ FIRST: "yes" });
      expect(plain.done).toBe(false);
      expect(second.done).toBe(false);
      yield* h.handshake(runner, alpha);
      for (const call of [first, plain, second])
        expect(yield* call.finished).toEqual([{ ok: true, result: alphaMember }]);
      expect(fixture.jobs).toHaveLength(1);
      expect(h.custodyEvents).toEqual([`open ${alpha}`]);
    }),
  ));

test("a different lake recovers and reuses its environment while install is held", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const env = { RECOVERED: "yes" };
      const other = yield* h.start("/w/beta", env);
      const call = h.call(install());
      const job = yield* fixture.job;
      yield* other.exit(crashed);
      const replacement = yield* h.nextRunner;
      expect(replacement.workspace).toBe("/w/beta");
      expect(replacement.env).toEqual(env);
      yield* h.handshake(replacement, "/w/beta");
      expect(
        yield* h.call({ operation: "lake-status", workspace: "/w/beta" }).finished,
      ).toMatchObject([{ ok: true, result: { path: "/w/beta", ready: true } }]);
      expect(job.running).toBe(true);
      call.endInput();
      expect(yield* call.finished).toEqual([]);
    }),
  ));

test("a queued install gets only the remaining two-minute budget, and cannot run after expiry", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const first = h.call(install());
      const job = yield* fixture.job;
      const second = h.call(install());
      yield* tick;
      yield* TestClock.adjust(100_000);
      job.exit({ code: 1 });
      yield* first.finished;
      const later = yield* until(() => fixture.jobs[1]);
      expect(later.spec.timeoutMs).toBe(20_000);
      const expired = h.call(install());
      yield* tick;
      yield* TestClock.adjust(120_000);
      later.exit({ code: 1 });
      yield* second.finished;
      expect(yield* expired.finished).toEqual([
        botlakeError("bun install in /w/alpha/.botlake failed: context deadline exceeded\n"),
      ]);
      expect(fixture.jobs).toHaveLength(2);
    }),
  ));

test("disconnect cancels queued starts and holds the install lock until the cancelled job is reaped", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup({ holdCancel: true });
      const h = yield* fixture.harness;
      const active = h.call(install());
      const job = yield* fixture.job;
      const queuedInstall = h.call(install());
      const queuedPlain = h.call(start());
      queuedInstall.endInput();
      yield* Effect.promise(() => queuedPlain.disconnect());
      expect(yield* queuedInstall.finished).toEqual([]);
      yield* until(() => (h.listener.inspect().handlers === 1 ? true : undefined));
      active.endInput();
      yield* until(() => (job.cancelled ? true : undefined));
      const survivor = h.call(start());
      yield* tick;
      expect(active.done).toBe(false);
      expect(h.custodyEvents).toEqual([]);
      job.finishCancel();
      expect(yield* active.finished).toEqual([]);
      const runner = yield* h.nextRunner;
      yield* h.handshake(runner, alpha);
      expect(yield* survivor.finished).toEqual([{ ok: true, result: alphaMember }]);
      expect(fixture.jobs).toHaveLength(1);
    }),
  ));

test("a caller can leave the lifecycle queue, but disconnect never interrupts an admitted start", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const installing = h.call(install());
      (yield* fixture.job).exit({ code: 0 });
      const admitted = yield* h.nextRunner;
      installing.endInput();
      const queued = h.call(start("/w/beta"));
      yield* Effect.promise(() => queued.disconnect());
      yield* until(() => (h.listener.inspect().handlers === 1 ? true : undefined));
      expect(installing.done).toBe(false);
      expect(h.custodyEvents).toEqual([`open ${alpha}`]);
      yield* h.handshake(admitted, alpha);
      expect(yield* installing.finished).toEqual([]);
      expect(yield* h.call(start()).finished).toEqual([{ ok: true, result: alphaMember }]);
      expect(h.custodyEvents).toEqual([`open ${alpha}`]);
    }),
  ));

test("disconnect after a successful install abandons the queued member start", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const installing = h.call(install());
      const job = yield* fixture.job;
      const started = h.call(start("/w/beta"));
      const blocker = yield* h.nextRunner;
      job.exit({ code: 0 });
      yield* tick;
      expect(installing.done).toBe(false);
      installing.endInput();
      expect(yield* installing.finished).toEqual([]);
      expect(started.done).toBe(false);
      yield* h.handshake(blocker, "/w/beta");
      yield* started.finished;
      expect(h.custodyEvents).toEqual(["open /w/beta"]);
    }),
  ));

test("orderly shutdown drains lakes and cancels active installs before shutting down custody", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup({ holdCancel: true });
      const h = yield* fixture.harness;
      const running = yield* h.start("/w/beta");
      const call = h.call(install());
      const job = yield* fixture.job;
      const shutdown = yield* Effect.forkChild(h.supervisor.shutdown);
      yield* until(() => (job.cancelled ? true : undefined));
      yield* h.answerDrain(running);
      expect(call.done).toBe(false);
      expect(h.custodyEvents).toEqual(["open /w/beta"]);
      job.finishCancel();
      yield* Fiber.join(shutdown);
      expect(h.custodyEvents).toEqual(["open /w/beta", "shutdown"]);
      expect(yield* call.finished).toEqual([botlakeError("supervisor is stopping")]);
      expect(yield* h.call(install()).finished).toEqual([botlakeError("supervisor is stopping")]);
      expect(fixture.jobs).toHaveLength(1);
    }),
  ));

test("a fatal admission fence refuses a queued start even when installation succeeds", () =>
  run(() =>
    Effect.gen(function* () {
      const fixture = setup();
      const h = yield* fixture.harness;
      const installed = h.call(install());
      const job = yield* fixture.job;
      const queued = h.call(start());
      h.supervisor.refuseStarts();
      job.exit({ code: 0 });
      expect(yield* installed.finished).toEqual([botlakeError("supervisor is stopping")]);
      expect(yield* queued.finished).toEqual([botlakeError("supervisor is stopping")]);
      expect(h.custodyEvents).toEqual([]);
    }),
  ));

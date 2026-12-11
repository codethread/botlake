import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";

import { bytes, coreVersion, reply } from "../lake/support.ts";
import { botlakeError, clean, crashed, harness, run, until } from "../supervisor-harness.ts";

const alphaPath = "/w/alpha";
const betaPath = "/w/beta";
const gammaPath = "/w/gamma";

const betaRecovering = (h: Effect.Success<typeof harness>) =>
  until(() =>
    h.supervisor
      .describe()
      .some(
        (lake) =>
          "path" in lake &&
          lake.path === betaPath &&
          "state" in lake &&
          lake.state === "recovering",
      )
      ? true
      : undefined,
  );

test("restart-host waits for every old lake to exit, then reuses the captured environments", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const alpha = yield* h.start(alphaPath, { A: "original alpha" });
      const beta = yield* h.start(betaPath, { A: "original beta" });
      const restarted = h.call({ operation: "restart-host", payload: { env: { A: "ignored" } } });
      yield* h.answerDrain(alpha, "restart");
      expect(yield* beta.control).toEqual({ kind: "drain", reason: "restart", finishMs: 5000 });
      yield* beta.reply(reply({ kind: "stopped", generation: beta.generation }));

      // The reply itself is not an exit. Status can read the draining lake while restart waits.
      expect(yield* h.call({ operation: "host-status" }).finished).toEqual([
        { ok: true, result: { coreVersion, members: 1 } },
      ]);
      expect(h.custodyEvents).toEqual([`open ${alphaPath}`, `open ${betaPath}`]);
      yield* beta.exit(clean);

      for (const original of [alpha, beta]) {
        const replacement = yield* h.nextRunner;
        expect(replacement.workspace).toBe(original.workspace);
        expect(replacement.generation).not.toBe(original.generation);
        expect(replacement.env).toEqual(original.env);
        yield* h.handshake(replacement, original.workspace);
      }
      expect(yield* restarted.finished).toEqual([{ ok: true, result: { ready: true } }]);
      expect(yield* h.call({ operation: "host-status" }).finished).toEqual([
        { ok: true, result: { coreVersion, members: 2 } },
      ]);
    }),
  ));

test("restart-host collects stop failures, still drains the later lakes, and restores none", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const alpha = yield* h.start(alphaPath);
      const beta = yield* h.start(betaPath);
      const gamma = yield* h.start(gammaPath);
      const restarted = h.call({ operation: "restart-host" });

      expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "restart" });
      yield* alpha.reply(
        reply({
          kind: "failed",
          generation: alpha.generation,
          phase: "stop",
          error: bytes('"boom"'),
        }),
      );
      yield* alpha.exit(clean);
      expect(yield* beta.control).toMatchObject({ kind: "drain", reason: "restart" });
      yield* beta.exit(crashed);
      yield* h.answerDrain(gamma, "restart");

      expect(yield* restarted.finished).toEqual([
        botlakeError('lake stop failed: "boom"\nlake exited during stop: exit status 1'),
      ]);
      expect(h.custodyEvents).toEqual([
        `open ${alphaPath}`,
        `open ${betaPath}`,
        `open ${gammaPath}`,
      ]);
      expect(yield* h.call({ operation: "host-status" }).finished).toEqual([
        { ok: true, result: { coreVersion: "", members: 0 } },
      ]);
    }),
  ));

test("restart-host collects replacement failures and still restores a healthy sibling", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const alpha = yield* h.start(alphaPath);
      const beta = yield* h.start(betaPath);
      const gamma = yield* h.start(gammaPath);
      const restarted = h.call({ operation: "restart-host" });
      for (const original of [alpha, beta, gamma]) yield* h.answerDrain(original, "restart");

      for (const path of [alphaPath, betaPath]) {
        const replacement = yield* h.nextRunner;
        expect(replacement.workspace).toBe(path);
        yield* replacement.reply(
          reply({
            kind: "failed",
            generation: replacement.generation,
            phase: "prepare",
            error: bytes('"bad configuration"'),
          }),
        );
      }
      const healthy = yield* h.nextRunner;
      expect(healthy.workspace).toBe(gammaPath);
      yield* h.handshake(healthy, gammaPath);

      expect(yield* restarted.finished).toEqual([
        botlakeError(
          `restart ${alphaPath}: lake prepare failed: "bad configuration"\n` +
            `restart ${betaPath}: lake prepare failed: "bad configuration"`,
        ),
      ]);
      expect(yield* h.call({ operation: "lake-list" }).finished).toEqual([
        { ok: true, result: [{ path: gammaPath, name: "gamma", coreVersion, lakeWireVersion: 1 }] },
      ]);
    }),
  ));

test.each(["before", "after"] as const)(
  "restart-host consumes queued recovery for a crash %s its snapshot",
  (when) =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const beta = yield* h.start(betaPath);
        // To queue the restart before the crash, hold the lock with an unfinished start.
        const starting =
          when === "before"
            ? h.call({ operation: "lake-start", workspace: alphaPath, payload: {} })
            : undefined;
        const alpha = starting === undefined ? yield* h.start(alphaPath) : yield* h.nextRunner;
        const restarted = h.call({ operation: "restart-host" });
        if (starting === undefined)
          expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "restart" });
        else yield* h.call({ operation: "host-status" }).finished;

        yield* beta.exit(crashed);
        yield* betaRecovering(h);
        if (starting !== undefined) {
          yield* h.handshake(alpha, alphaPath);
          expect((yield* starting.finished)[0]).toMatchObject({ ok: true });
          expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "restart" });
        }
        yield* alpha.reply(reply({ kind: "stopped", generation: alpha.generation }));
        yield* alpha.exit(clean);

        expect(yield* restarted.finished).toEqual([
          botlakeError("lake exited during stop: exit status 1"),
        ]);
        // The next ordinary start proves the queued recovery did not spawn before yielding the lock.
        const started = h.call({ operation: "lake-start", workspace: gammaPath, payload: {} });
        const fresh = yield* h.nextRunner;
        expect(fresh.workspace).toBe(gammaPath);
        yield* h.handshake(fresh, gammaPath);
        expect(yield* started.finished).toEqual([
          { ok: true, result: { path: gammaPath, name: "gamma", coreVersion, lakeWireVersion: 1 } },
        ]);
      }),
    ),
);

test("a recovery consumed by restart-host cannot replace a later crashed generation", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const alpha = yield* h.start(alphaPath);
      const beta = yield* h.start(betaPath, { A: "old" });
      const restarted = h.call({ operation: "restart-host" });
      expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "restart" });

      // These starts queue for the lifecycle lock before the old beta's recovery.
      const newEnv = { A: "new" };
      const betaStarted = h.call({
        operation: "lake-start",
        workspace: betaPath,
        payload: { env: newEnv },
      });
      const gammaStarted = h.call({ operation: "lake-start", workspace: gammaPath, payload: {} });
      yield* h.call({ operation: "host-status" }).finished;
      yield* beta.exit(crashed);
      yield* betaRecovering(h);
      yield* alpha.reply(reply({ kind: "stopped", generation: alpha.generation }));
      yield* alpha.exit(clean);
      expect(yield* restarted.finished).toEqual([
        botlakeError("lake exited during stop: exit status 1"),
      ]);

      const freshBeta = yield* h.nextRunner;
      expect(freshBeta.workspace).toBe(betaPath);
      yield* h.handshake(freshBeta, betaPath);
      expect((yield* betaStarted.finished)[0]).toMatchObject({ ok: true });
      const gamma = yield* h.nextRunner;
      expect(gamma.workspace).toBe(gammaPath);
      // Gamma holds the lock, so both beta recoveries will be queued when it finishes.
      yield* freshBeta.exit(crashed);
      yield* betaRecovering(h);
      yield* h.handshake(gamma, gammaPath);
      expect((yield* gammaStarted.finished)[0]).toMatchObject({ ok: true });

      const recovered = yield* h.nextRunner;
      expect(recovered.workspace).toBe(betaPath);
      expect(recovered.env).toEqual(newEnv);
      yield* h.handshake(recovered, betaPath);
      expect(
        (yield* h.call({ operation: "lake-status", workspace: betaPath }).finished)[0],
      ).toMatchObject({ ok: true });
    }),
  ));

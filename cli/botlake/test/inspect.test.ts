import { expect, test } from "bun:test";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { buildInspectSnapshot } from "../src/application/inspect.ts";
import { invocationInspection } from "../src/application/invocation-inspection.ts";
import { encodeValue } from "../src/domain/wire/frames.ts";
import { bytes, reply, text } from "./lake/support.ts";
import {
  crashed,
  frameLine,
  harness,
  healthyNative,
  run,
  tick,
  until,
} from "./supervisor-harness.ts";

const workspace = "/w/alpha";

test("inspect reports quiet streams and reader backpressure, and drops disconnected invocations", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.start(workspace, { SECRET: "private-env" });
      const client = h.listener.request(
        bytes(
          frameLine({
            protocol_version: 1,
            request_id: "inspect-invocation",
            operation: "invoke",
            workspace,
            payload: { name: "events", secret: "private-input" },
          }),
        ),
      );
      const exchange = yield* h.exchange(0);
      const identity = {
        workspace,
        generation: runner.generation,
        requestId: "inspect-invocation",
        invocationId: exchange.invocationId,
      };
      exchange.push(frameLine({ kind: "stream", invocation_id: exchange.invocationId }));
      yield* until(() => (h.listener.inspect().bufferedBytes > 0 ? true : undefined));
      yield* TestClock.adjust("1234 millis");
      const bufferedBytes = h.listener.inspect().bufferedBytes;
      const blocked = yield* h.call({ operation: "inspect" }).finished;
      expect(bufferedBytes).toBeGreaterThan(0);
      expect(blocked[0]).toMatchObject({
        ok: true,
        result: {
          listener: { connections: 2, bufferedBytes },
          upstream: { open: 1, limit: 1024, refused: 0 },
          invocations: {
            inFlight: 1,
            sample: [
              {
                ...identity,
                ageMs: 1234,
                phase: "relaying",
                streaming: true,
                quiet: false,
                blockedOnReader: true,
              },
            ],
          },
        },
      });
      yield* Effect.promise(() => client.read());
      const partial = '{"kind":"item","value":"private-output"';
      exchange.push(partial);
      yield* tick;
      const quiet = yield* h.call({ operation: "inspect" }).finished;
      expect(quiet[0]).toMatchObject({
        ok: true,
        result: {
          bufferedBytes: partial.length,
          invocations: {
            inFlight: 1,
            bufferedBytes: partial.length,
            sample: [
              {
                ...identity,
                phase: "awaiting-frame",
                streaming: true,
                quiet: true,
                blockedOnReader: false,
              },
            ],
          },
        },
      });
      expect(JSON.stringify([blocked, quiet])).not.toMatch(/private-(env|input|output)/u);
      yield* Effect.promise(() => client.disconnect());
      yield* until(() =>
        exchange.closed && h.listener.inspect().handlers === 0 ? true : undefined,
      );
      expect((yield* h.call({ operation: "inspect" }).finished)[0]).toMatchObject({
        result: {
          bufferedBytes: 0,
          upstream: { open: 0 },
          invocations: { inFlight: 0, sample: [] },
        },
      });
    }),
  ));

test("inspect bounds lifecycle history and remembers the exit of the last generation", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      let runner = yield* h.start(workspace);
      for (let i = 0; i < 4; i++) {
        const restart = h.call({ operation: "lake-restart", workspace, payload: {} });
        yield* h.answerDrain(runner, "restart");
        runner = yield* h.nextRunner;
        yield* h.handshake(runner, workspace);
        expect((yield* restart.finished)[0]).toMatchObject({ ok: true });
      }
      const crashedGeneration = runner.generation;
      yield* runner.exit(crashed);
      runner = yield* h.nextRunner;
      // The replacement has spawned but hasn't published. It is still visible to inspect.
      const snapshot = (yield* h.call({ operation: "inspect" }).finished)[0];
      const wire = JSON.stringify(snapshot);
      expect(snapshot).toMatchObject({
        ok: true,
        result: {
          members: [
            {
              path: workspace,
              state: "awaitingPrepared",
              generation: runner.generation,
              pid: 6,
              recoveries: 1,
              lastExit: {
                generation: crashedGeneration,
                code: 1,
                signal: null,
              },
            },
          ],
        },
      });
      // No old initial start; exactly 16 recent records including the crash and replacement spawn.
      expect(wire.match(/"event":/gu)).toHaveLength(16);
      expect(wire).not.toContain('"event":"START"');
      expect(wire).toContain('"to":"recovering"');
      yield* runner.reply(
        reply({
          kind: "failed",
          generation: runner.generation,
          phase: "prepare",
          error: bytes('"private-start-error"'),
        }),
      );
      yield* runner.exit(crashed);
      yield* tick;
      const failure = (yield* h.call({ operation: "inspect" }).finished)[0];
      expect(failure).toMatchObject({ result: { members: [{ state: "failed", pid: null }] } });
      expect(JSON.stringify(failure)).not.toContain("private-start-error");
    }),
  ));

test("inspect reports the full member count but samples only 64 members", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      for (let i = 0; i < 65; i++) yield* h.start(`/w/lake${i}`);
      const snapshot = (yield* h.call({ operation: "inspect" }).finished)[0];
      expect(snapshot).toMatchObject({ ok: true, result: { memberCount: 65, membersOmitted: 1 } });
      expect(JSON.stringify(snapshot).match(/"state":"ready"/gu)).toHaveLength(64);
    }),
  ));

test("inspect limits invocation and custody samples without losing totals or exposing raw records", () => {
  const invocations = invocationInspection(Effect.runSync(Clock.clockWith(Effect.succeed)));
  const inflight = Array.from({ length: 65 }, (_, i) =>
    invocations.admit({
      workspace,
      generation: "one",
      invocationId: String(i),
      requestId: "r".repeat(1024),
    }),
  );
  for (const invocation of inflight) invocation.buffered(1);
  const processes = Array.from({ length: 65 }, (_, i) => ({
    owner: "owner",
    key: `key${i}`,
    handle: `p${i}`,
    spec: { env: "private-spec" },
    stdout: "private-output",
  }));
  const snapshot = buildInspectSnapshot({
    tracing: { enabled: false, droppedSpans: 0, failedHttpAttempts: 0, lastFailure: null },
    logging: { bufferedBytes: 0, droppedLines: 0, lastWriteError: null },
    native: healthyNative,
    facts: {
      pid: 7,
      runtimeVersion: "1.0.0-test",
      botlakeVersion: "test",
      supervisorBuildId: "test",
      addonPath: "/addon.node",
    },
    uptimeMs: 5,
    memory: { rss: 1, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 },
    members: {
      inspect: () => ({
        memberCount: 0,
        membersOmitted: 0,
        members: [],
        invocations: invocations.inspect(),
      }),
    },
    listener: () => ({ connections: 67, handlers: 67, bufferedBytes: 1 }),
    transport: { gauge: () => ({ open: 65, limit: 65, refused: 1 }), bufferedBytes: () => 3 },
    custody: {
      activeProcesses: { [workspace]: processes },
      custodyFaults: Object.fromEntries(processes.map(({ key }) => [`/${key}`, "private-panic"])),
    },
  });
  expect(snapshot).toMatchObject({
    runtime: "bun",
    runtimeVersion: "1.0.0-test",
    uptimeMs: 5,
    addonPath: "/addon.node",
    bufferedBytes: 69,
    invocations: { inFlight: 65, omitted: 1 },
    custody: { activeProcesses: 65, processesOmitted: 1, faultedWorkspaces: 65 },
  });
  expect(snapshot.invocations.sample).toHaveLength(64);
  expect(snapshot.invocations.sample[0]?.requestId).toHaveLength(128);
  expect(snapshot.custody.processSample).toHaveLength(64);
  expect(snapshot.custody.faultSample).toHaveLength(64);
  expect(text(encodeValue(snapshot))).not.toContain("private-");
  for (const invocation of inflight) invocation.finish();
  expect(invocations.inspect()).toEqual({ inFlight: 0, omitted: 0, bufferedBytes: 0, sample: [] });
});

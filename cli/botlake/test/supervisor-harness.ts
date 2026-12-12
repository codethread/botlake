/**
 * The supervisor over in-memory ports and a test clock: requests go in as lines through the
 * memory listener, the fake host plays each runner and the fake transport plays each lake.
 */
import { expect } from "bun:test";
import { basename, resolve } from "node:path";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { jsonLines } from "../src/adapters/stderr-logging.ts";
import { supervisorEnvLayer } from "../src/adapters/supervisor-env.ts";
import { coreStreamRevocationLayer } from "../src/adapters/supervisor-runtime.ts";
import { Supervisor, supervisorLayer } from "../src/application/supervisor.ts";
import { CapturedJobs } from "../src/ports/jobs.ts";
import type { MemberExit } from "../src/ports/lake-host.ts";
import { Listener, ListenerInspection, type BoundListener } from "../src/ports/listener.ts";
import { LogInspection } from "../src/ports/logging.ts";
import {
  InspectNative,
  SupervisorFacts,
  SupervisorIds,
  SupervisorMemory,
  type NativeDiagnostics,
} from "../src/ports/supervisor-runtime.ts";
import { WorkspaceCustodies } from "../src/ports/workspace-custodies.ts";
import { WorkspacePaths } from "../src/ports/workspace-paths.ts";
import { TestFailure } from "./fakes/failure.ts";
import { makeFakeLakeHost } from "./fakes/lake-host.ts";
import { fakeLakeTransport, type FakeExchange } from "./fakes/lake-transport.ts";
import { memoryListener } from "./fakes/memory-listener.ts";
import { bytes, coreVersion, reply, text } from "./lake/support.ts";

// Top-level values without a JSON representation produce undefined.
const stringify: (value: unknown) => string | undefined = JSON.stringify;

const noJobFaults = { count: 0, lastPid: null, lastError: null };
export const healthyNative: NativeDiagnostics = {
  panics: 0,
  lastPanicLocation: null,
  exitNoticePanics: 0,
  lastExitNoticePanicPid: null,
  jobReclaimPanics: noJobFaults,
  jobReclaimUnscheduled: noJobFaults,
  jobKillFailures: noJobFaults,
  jobExitCheckFailures: noJobFaults,
  jobReapFailures: noJobFaults,
};

export const clean: MemberExit = {
  code: 0,
  signal: null,
  forced: false,
  phase: "stopped",
  lease: "available",
  logPath: null,
};
export const crashed: MemberExit = { ...clean, code: 1, phase: "ready" };

/** Lets supervisor fibers and memory-listener promises run. */
export const tick = Effect.gen(function* () {
  for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
});

/** Polls, yielding to the event loop between reads, for a condition reached asynchronously. */
export const until = <A>(read: () => A | undefined) =>
  Effect.gen(function* () {
    // A wall-clock bound, so a condition that never arrives fails instead of hanging.
    const giveUp = performance.now() + 200;
    while (true) {
      const value = read();
      if (value !== undefined) return value;
      if (performance.now() >= giveUp) throw new Error("condition not reached");
      yield* Effect.yieldNow;
    }
  });

interface Call {
  readonly frames: readonly unknown[];
  readonly done: boolean;
  readonly finished: Effect.Effect<readonly unknown[]>;
  endInput(): void;
  disconnect(): Promise<void>;
}

export const makeHarness = <A>(overrides?: Layer.Layer<A>) =>
  Effect.gen(function* () {
    const host = yield* makeFakeLakeHost;
    const { nextRunner } = host;
    const transport = fakeLakeTransport();
    const custodyEvents: string[] = [];
    const opened = new Set<string>();
    const custody = Layer.succeed(WorkspaceCustodies, {
      open: (workspace) =>
        Effect.sync(() => {
          opened.add(workspace);
          custodyEvents.push(`open ${workspace}`);
        }),
      request: (workspace, operation) =>
        opened.has(workspace)
          ? Effect.sync(() => {
              custodyEvents.push(`${operation} ${workspace}`);
              return bytes('{"processes":[]}');
            })
          : Effect.fail(new TestFailure("workspace has no process custody")),
      snapshot: Effect.succeed({ activeProcesses: {}, custodyFaults: {} }),
      logLive: Effect.void,
      shutdown: Effect.sync(() => {
        custodyEvents.push("shutdown");
      }),
    });
    const memory = memoryListener();
    let bound: BoundListener;
    let id = 0;
    const defaults = Layer.mergeAll(
      custody,
      memory.layer,
      host.layer,
      transport.layer,
      supervisorEnvLayer({}),
      Layer.succeed(LogInspection, () => ({
        bufferedBytes: 0,
        droppedLines: 0,
        lastWriteError: null,
      })),
      Layer.succeed(ListenerInspection, () => bound.inspect()),
      Layer.succeed(CapturedJobs, {
        run: () => Effect.fail(new TestFailure("unexpected install")),
      }),
      Layer.succeed(WorkspacePaths, {
        canonical: (path, cwd) => {
          const target = resolve(cwd === "" ? "/" : cwd, path);
          return target.includes("missing")
            ? Effect.fail(new TestFailure(`cannot resolve ${target}`))
            : Effect.succeed(target);
        },
      }),
      Layer.succeed(SupervisorFacts, {
        addonPath: "/test/botlake-native.node",
        pid: 7,
        runtimeVersion: "1.0.0-test",
        botlakeVersion: "0.0.0-test",
        home: "/supervisor-home",
        supervisorBuildId: "test",
      }),
      Layer.succeed(SupervisorIds, () => (++id).toString(16).padStart(32, "0")),
      coreStreamRevocationLayer,
      Layer.succeed(InspectNative, () => healthyNative),
      Layer.succeed(SupervisorMemory, () => ({
        rss: 1,
        heapTotal: 1,
        heapUsed: 1,
        external: 1,
        arrayBuffers: 1,
      })),
    );
    const adapters = overrides === undefined ? defaults : Layer.merge(defaults, overrides);
    const context = yield* Layer.build(supervisorLayer.pipe(Layer.provideMerge(adapters)));
    const supervisor = Context.get(context, Supervisor);
    const listen = Context.get(context, Listener);
    bound = yield* Effect.acquireRelease(
      listen("/fake/botlake.sock", supervisor.handle, (cause) => {
        throw Cause.squash(cause);
      }).pipe(Effect.orDie),
      (listener) => listener.close,
    );
    const listener = yield* memory.bound;
    let requests = 0;

    /** One request; a string `payload` is sent as raw JSON, so large integers survive. */
    const call = (fields: Record<string, unknown>, terminator?: "LF" | "EOF"): Call => {
      const { payload, ...rest } = fields;
      const envelope = JSON.stringify({
        protocol_version: 1,
        request_id: `r${++requests}`,
        ...rest,
      });
      const raw = typeof payload === "string" ? payload : stringify(payload);
      const line = `${raw === undefined ? envelope : `${envelope.slice(0, -1)},"payload":${raw}}`}\n`;
      return callRaw(bytes(line), terminator);
    };

    const callRaw = (line: Uint8Array, terminator?: "LF" | "EOF"): Call => {
      const client = listener.request(line, terminator);
      const frames: unknown[] = [];
      let done = false;
      const finished = (async () => {
        for (;;) {
          const read = await client.read().catch(() => ({ done: true, value: undefined }));
          if (read.done || read.value === undefined) break;
          for (const frame of text(read.value)
            .split("\n")
            .filter((part) => part !== ""))
            frames.push(JSON.parse(frame));
        }
        done = true;
        return frames;
      })();
      return {
        frames,
        get done() {
          return done;
        },
        finished: Effect.promise(() => finished),
        endInput: () => {
          client.endInput();
        },
        disconnect: () => client.disconnect(),
      };
    };

    /** `lake-start` through prepared and ready; returns the runner playing the lake. */
    const start = (path: string, lakeEnv?: Record<string, string>, name = basename(path)) =>
      Effect.gen(function* () {
        const payload = { env: lakeEnv ?? { A: "1" } };
        const started = call({ operation: "lake-start", workspace: path, payload });
        const runner = yield* nextRunner;
        yield* handshake(runner, path, name);
        expect(yield* started.finished).toEqual([
          { ok: true, result: { path, name, coreVersion, lakeWireVersion: 1 } },
        ]);
        return runner;
      });

    type Runner = Effect.Success<typeof nextRunner>;
    const handshake = (runner: Runner, path: string, name = basename(path)) =>
      Effect.gen(function* () {
        yield* runner.reply(prepared(runner.generation, name));
        expect(yield* runner.control).toEqual({ kind: "activate" });
        yield* runner.reply(ready(runner.generation, name, path));
      });

    /** The runner answers a drain: stopped, then a clean exit. */
    const answerDrain = (runner: Runner, reason: "stop" | "restart" = "stop") =>
      Effect.gen(function* () {
        expect(yield* runner.control).toEqual({ kind: "drain", reason, finishMs: 5000 });
        yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
        yield* runner.exit(clean);
      });

    /** The next exchange the fake lake receives, with its invocation ID. */
    const exchange = (index: number) =>
      Effect.map(
        until(() => transport.exchanges[index]),
        (found): FakeExchange & { readonly invocationId: string } => {
          const body: unknown = JSON.parse(found.body);
          const invocationId =
            typeof body === "object" && body !== null && "invocation_id" in body
              ? String(body.invocation_id)
              : "";
          return Object.assign(found, { invocationId });
        },
      );

    return {
      supervisor,
      listener,
      call,
      callRaw,
      start,
      handshake,
      answerDrain,
      exchange,
      nextRunner,
      transport,
      custodyEvents,
    };
  });

export const harness = makeHarness();

export function prepared(generation: string, name: string) {
  return reply({ kind: "prepared", generation, wireVersion: 1, name, coreVersion });
}

export function ready(generation: string, name: string, path: string) {
  return reply({
    kind: "ready",
    generation,
    info: bytes(JSON.stringify({ name, coreVersion, path })),
  });
}

export function frameLine(fields: Record<string, unknown>): string {
  return `${JSON.stringify(fields)}\n`;
}

export function botlakeError(message: string) {
  return { ok: false, error: { type: "error", code: "botlake", message } };
}

export function lifecycle(reason: "stop" | "restart", delivery: "not-admitted" | "uncertain") {
  return {
    type: "error",
    code: reason === "restart" ? "lake-restarting" : "lake-stopping",
    message: reason === "restart" ? "Lake is restarting" : "Lake is stopping",
    details: { workspace: "/w/alpha", delivery },
  };
}

/** Runs a test with a test clock, capturing every structured log line. */
export function run(body: (logs: unknown[]) => Effect.Effect<void, unknown, Scope.Scope>) {
  return Effect.runPromise(withTestRuntime(body));
}

/** Exercises the shared fake lake lifecycle before any unit test is measured. */
export function warmSupervisorHarness() {
  let step = "fixture setup";
  const warmup = withTestRuntime(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      const workspace = "/w/warmup";
      step = "lake-start";
      const original = yield* h.start(workspace);
      step = "lake-restart";
      const restart = h.call({ operation: "lake-restart", workspace });
      const [replacement] = yield* Effect.all(
        [
          Effect.gen(function* () {
            yield* h.answerDrain(original, "restart");
            const runner = yield* h.nextRunner;
            yield* h.handshake(runner, workspace);
            return runner;
          }),
          requireWarmupReply(step, restart),
        ],
        { concurrency: 2 },
      );
      step = "lake-stop";
      const stop = h.call({ operation: "lake-stop", workspace });
      yield* Effect.all([h.answerDrain(replacement), requireWarmupReply(step, stop)], {
        concurrency: 2,
        discard: true,
      });
    }),
  );
  // Time out outside the TestClock so interruption closes the fixture scope on a live deadline.
  return Effect.runPromise(
    warmup.pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.fail(new TestFailure(`supervisor warm-up timed out during ${step}`)),
      }),
    ),
  );
}

export const messages = (logs: readonly unknown[]) =>
  logs.map((entry) =>
    typeof entry === "object" && entry !== null && "message" in entry ? entry.message : undefined,
  );

function requireWarmupReply(operation: string, call: Call) {
  return call.finished.pipe(
    Effect.flatMap((frames) => {
      const [frame] = frames;
      if (
        frames.length === 1 &&
        typeof frame === "object" &&
        frame !== null &&
        "ok" in frame &&
        frame.ok === true
      )
        return Effect.void;
      return Effect.fail(
        new TestFailure(`supervisor warm-up ${operation} failed: ${JSON.stringify(frames)}`),
      );
    }),
  );
}

function withTestRuntime(body: (logs: unknown[]) => Effect.Effect<void, unknown, Scope.Scope>) {
  const logs: unknown[] = [];
  return body(logs).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(
        TestClock.layer(),
        Logger.layer([
          jsonLines((line) => {
            logs.push(JSON.parse(line));
          }),
        ]),
      ),
    ),
  );
}

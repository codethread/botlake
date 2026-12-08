/* oxlint-disable import/max-dependencies -- the harness wires every in-memory port. */
/**
 * The supervisor over in-memory ports and a test clock: requests go in as lines through the
 * memory listener, the fake host plays each runner and the fake transport plays each lake.
 */
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { jsonLines } from "../src/adapters/stderr-logging.ts";
import { supervisorEnv } from "../src/adapters/supervisor-env.ts";
import { makeSupervisor, type SupervisorOptions } from "../src/application/supervisor.ts";
import type { MemberExit } from "../src/ports/lake-host.ts";
import type { WorkspaceCustodies } from "../src/ports/workspace-custodies.ts";
import { TestFailure } from "./fakes/failure.ts";
import { makeFakeLakeHost } from "./fakes/lake-host.ts";
import { fakeLakeTransport, type FakeExchange } from "./fakes/lake-transport.ts";
import { memoryListener } from "./fakes/memory-listener.ts";
import { bytes, coreVersion, reply, text } from "./lake/support.ts";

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
export const tick = Effect.promise(() => Bun.sleep(2));

/** Waits, in real time, for a condition the supervisor reaches asynchronously. */
export const until = <A>(read: () => A | undefined) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const value = read();
      if (value !== undefined) return value;
      await Bun.sleep(2);
    }
    throw new Error("condition not reached");
  });

interface Call {
  readonly frames: readonly unknown[];
  readonly done: boolean;
  readonly finished: Effect.Effect<readonly unknown[]>;
  endInput(): void;
  disconnect(): Promise<void>;
}

export const makeHarness = (options: Partial<SupervisorOptions> = {}) =>
  Effect.gen(function* () {
    const { host, nextRunner } = yield* makeFakeLakeHost;
    const transport = fakeLakeTransport();
    const custodyEvents: string[] = [];
    const opened = new Set<string>();
    const custody: WorkspaceCustodies = {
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
    };
    const env = options.env ?? supervisorEnv(process.env);
    let listener: ReturnType<typeof memoryListener>;
    const supervisor = yield* makeSupervisor({
      env,
      logging: () => ({ bufferedBytes: 0, droppedLines: 0, lastWriteError: null }),
      listener: () => listener.inspect(),
      jobs: { run: () => Effect.fail(new TestFailure("unexpected install")) },
      host,
      transport,
      custody,
      canonical: (path) => {
        if (path.includes("missing")) throw new Error(`lstat ${path}: no such file or directory`);
        return path;
      },
      facts: {
        addonPath: "/test/botlake-native.node",
        pid: 7,
        runtimeVersion: "1.0.0-test",
        botlakeVersion: "0.0.0-test",
        supervisorBuildId: "test",
      },
      randomId: () => randomBytes(16).toString("hex"),
      memory: () => ({ rss: 1, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 }),
      ...options,
    });
    listener = memoryListener(supervisor.handle, (error) => {
      throw error;
    });
    let requests = 0;

    /** One request; a string `payload` is sent as raw JSON, so large integers survive. */
    const call = (fields: Record<string, unknown>, terminator?: "LF" | "EOF"): Call => {
      const { payload, ...rest } = fields;
      const envelope = JSON.stringify({
        protocol_version: 1,
        request_id: `r${++requests}`,
        ...rest,
      });
      const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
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
      env,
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
  const logs: unknown[] = [];
  return Effect.runPromise(
    body(logs).pipe(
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
    ),
  );
}

export const messages = (logs: readonly unknown[]) =>
  logs.map((entry) =>
    typeof entry === "object" && entry !== null && "message" in entry ? entry.message : undefined,
  );

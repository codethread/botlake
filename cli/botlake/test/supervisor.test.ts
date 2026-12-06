/* oxlint-disable import/max-dependencies -- the harness wires every in-memory port. */
/**
 * The supervisor over in-memory ports and a test clock: requests go in as lines through the
 * memory listener, the fake host plays each runner and the fake transport plays each lake.
 */
import { describe, expect, test } from "bun:test";
import { basename } from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeFakeLakeHost } from "../src/adapters/fake-lake-host.ts";
import { fakeLakeTransport, type FakeExchange } from "../src/adapters/fake-lake-transport.ts";
import { memoryListener } from "../src/adapters/memory-listener.ts";
import { jsonLines } from "../src/application/logging.ts";
import { makeSupervisor } from "../src/application/supervisor.ts";
import type { MemberExit } from "../src/ports/lake-host.ts";
import type { WorkspaceCustodies } from "../src/ports/workspace-custodies.ts";
import { bytes, coreVersion, reply, text } from "./lake/support.ts";

const clean: MemberExit = {
  code: 0,
  signal: null,
  forced: false,
  phase: "stopped",
  lease: "available",
  logPath: null,
};
const crashed: MemberExit = { ...clean, code: 1, phase: "ready" };

/** Lets supervisor fibers and memory-listener promises run. */
const tick = Effect.promise(() => Bun.sleep(2));

/** Waits, in real time, for a condition the supervisor reaches asynchronously. */
const until = <A>(read: () => A | undefined) =>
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

const harness = Effect.gen(function* () {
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
        : Effect.fail(new Error("workspace has no process custody")),
    activeProcesses: Effect.succeed({}),
    shutdown: Effect.sync(() => {
      custodyEvents.push("shutdown");
    }),
  };
  const supervisor = yield* makeSupervisor({
    host,
    transport,
    custody,
    canonical: (path) => {
      if (path.includes("missing")) throw new Error(`lstat ${path}: no such file or directory`);
      return path;
    },
    facts: { pid: 7, botlakeVersion: "0.0.0-test", supervisorBuildId: "test" },
  });
  const listener = memoryListener(supervisor.handle, (error) => {
    throw error;
  });
  let requests = 0;

  /** One request; a string `payload` is sent as raw JSON, so large integers survive. */
  const call = (fields: Record<string, unknown>, terminator?: "LF" | "EOF"): Call => {
    const { payload, ...rest } = fields;
    const envelope = JSON.stringify({ protocol_version: 1, request_id: `r${++requests}`, ...rest });
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    const line = `${raw === undefined ? envelope : `${envelope.slice(0, -1)},"payload":${raw}}`}\n`;
    const client = listener.request(bytes(line), terminator);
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
  const start = (path: string, env?: Record<string, string>, name = basename(path)) =>
    Effect.gen(function* () {
      const payload = { env: env ?? { A: "1" } };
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
    call,
    start,
    handshake,
    answerDrain,
    exchange,
    nextRunner,
    transport,
    custodyEvents,
  };
});

function prepared(generation: string, name: string) {
  return reply({ kind: "prepared", generation, wireVersion: 1, name, coreVersion });
}

function ready(generation: string, name: string, path: string) {
  return reply({
    kind: "ready",
    generation,
    info: bytes(JSON.stringify({ name, coreVersion, path })),
  });
}

function frameLine(fields: Record<string, unknown>): string {
  return `${JSON.stringify(fields)}\n`;
}

function botlakeError(message: string) {
  return { ok: false, error: { type: "error", code: "botlake", message } };
}

function lifecycle(reason: "stop" | "restart", delivery: "not-admitted" | "uncertain") {
  return {
    type: "error",
    code: reason === "restart" ? "lake-restarting" : "lake-stopping",
    message: reason === "restart" ? "Lake is restarting" : "Lake is stopping",
    details: { workspace: "/w/alpha", delivery },
  };
}

/** Runs a test with a test clock, capturing every structured log line. */
function run(body: (logs: unknown[]) => Effect.Effect<void, unknown, Scope.Scope>) {
  const logs: unknown[] = [];
  return Effect.runPromise(
    body(logs).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.provide(
        Logger.layer([
          jsonLines((line) => {
            logs.push(JSON.parse(line));
          }),
        ]),
      ),
    ),
  );
}

const messages = (logs: readonly unknown[]) =>
  logs.map((entry) =>
    typeof entry === "object" && entry !== null && "message" in entry ? entry.message : undefined,
  );

describe("requests", () => {
  test("bad envelopes and unknown operations get Go's error frame", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        expect(yield* h.call({ protocol_version: 2 }).finished).toEqual([
          botlakeError("protocol_version=1 and request_id are required"),
        ]);
        expect(yield* h.call({ operation: "frobnicate" }).finished).toEqual([
          botlakeError("unknown Botlake operation: frobnicate"),
        ]);
        expect(yield* h.call({ operation: "lake-resolve", workspace: "alpha" }).finished).toEqual([
          botlakeError("unknown workspace: alpha"),
        ]);
        expect(
          yield* h.call({ operation: "lake-start", workspace: "/w/missing", payload: {} }).finished,
        ).toEqual([botlakeError("lstat /w/missing: no such file or directory")]);
      }),
    ));

  test("lake-start returns an existing member as it is, and invoke needs an object", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const again = h.call({ operation: "lake-start", workspace: "alpha", payload: { env: {} } });
        expect(yield* again.finished).toEqual([
          {
            ok: true,
            result: { path: "/w/alpha", name: "alpha", coreVersion, lakeWireVersion: 1 },
          },
        ]);
        expect(
          yield* h.call({ operation: "invoke", workspace: "alpha", payload: null }).finished,
        ).toEqual([botlakeError("invoke payload must be an object")]);
        expect(h.custodyEvents).toEqual(["open /w/alpha"]);
      }),
    ));

  test("a peer workspace override routes the invocation, and only supervisor members are injected", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const invoked = h.call({
          operation: "invoke",
          workspace: "elsewhere",
          payload: '{"name":"ping","big":9007199254740993,"workspace":"alpha","request_id":"x"}',
        });
        const exchange = yield* h.exchange(0);
        expect(exchange.body).toStartWith(
          '{"name":"ping","big":9007199254740993,"workspace":"/w/alpha"',
        );
        exchange.push(
          frameLine({
            kind: "result",
            invocation_id: exchange.invocationId,
            value: 1,
            content_type: "a/b",
          }),
        );
        expect(yield* invoked.finished).toEqual([{ ok: true, result: 1, content_type: "a/b" }]);
      }),
    ));
});

describe("deadlines", () => {
  test("one 15 s budget covers prepared and ready", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        const runner = yield* h.nextRunner;
        yield* TestClock.adjust(14_000);
        yield* runner.reply(prepared(runner.generation, "alpha"));
        expect(yield* runner.control).toEqual({ kind: "activate" });
        yield* TestClock.adjust(999);
        yield* tick;
        expect(started.done).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* started.finished).toEqual([
          botlakeError("lake startup timed out before ready"),
        ]);
      }),
    ));

  test("prepared times out at 15 s", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        yield* h.nextRunner;
        yield* TestClock.adjust(14_999);
        yield* tick;
        expect(started.done).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* started.finished).toEqual([
          botlakeError("lake startup timed out before prepared"),
        ]);
      }),
    ));

  test("a stop gets 10 s for the stopped reply, then the runner is killed", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
        expect(yield* runner.control).toMatchObject({ kind: "drain" });
        yield* TestClock.adjust(9_999);
        yield* tick;
        expect(stopped.done).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* stopped.finished).toEqual([botlakeError("lake shutdown timed out")]);
        expect(yield* h.call({ operation: "lake-list" }).finished).toEqual([
          { ok: true, result: [] },
        ]);
      }),
    ));
});

describe("replies racing deadlines and exits", () => {
  test("a ready reply 1 ms before the startup deadline publishes", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        const runner = yield* h.nextRunner;
        yield* runner.reply(prepared(runner.generation, "alpha"));
        expect(yield* runner.control).toEqual({ kind: "activate" });
        yield* TestClock.adjust(14_999);
        yield* runner.reply(ready(runner.generation, "alpha", "/w/alpha"));
        yield* tick;
        yield* TestClock.adjust(1);
        expect((yield* started.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("a stopped reply 1 ms before the stop deadline wins, even if the exit comes after it", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
        expect(yield* runner.control).toMatchObject({ kind: "drain" });
        yield* TestClock.adjust(9_999);
        yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
        yield* tick;
        yield* TestClock.adjust(2);
        yield* tick;
        expect(stopped.done).toBe(false);
        yield* runner.exit(clean);
        expect((yield* stopped.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("a ready reply buffered before an observed exit never publishes", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        const runner = yield* h.nextRunner;
        yield* runner.reply(prepared(runner.generation, "alpha"));
        expect(yield* runner.control).toEqual({ kind: "activate" });
        yield* runner.reply(ready(runner.generation, "alpha", "/w/alpha"));
        yield* runner.exit(crashed);
        expect(yield* started.finished).toEqual([
          botlakeError("lake exited before ready: exit status 1"),
        ]);
      }),
    ));

  test("a failed reply buffered before an observed exit keeps its diagnostic", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        const runner = yield* h.nextRunner;
        yield* runner.reply(prepared(runner.generation, "alpha"));
        expect(yield* runner.control).toEqual({ kind: "activate" });
        const error = bytes('"boom"');
        yield* runner.reply(
          reply({ kind: "failed", generation: runner.generation, phase: "activate", error }),
        );
        yield* runner.exit(crashed);
        expect(yield* started.finished).toEqual([botlakeError("lake activate failed: boom")]);
      }),
    ));
});

describe("lifecycle", () => {
  test("a name collision is refused between prepared and activate", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/one/alpha");
        const started = h.call({ operation: "lake-start", workspace: "/w/two/alpha", payload: {} });
        const runner = yield* h.nextRunner;
        yield* runner.reply(prepared(runner.generation, "alpha"));
        expect(yield* started.finished).toEqual([botlakeError("duplicate workspace name: alpha")]);
        expect(yield* h.call({ operation: "lake-resolve", workspace: "alpha" }).finished).toEqual([
          {
            ok: true,
            result: { path: "/w/one/alpha", name: "alpha", coreVersion, lakeWireVersion: 1 },
          },
        ]);
      }),
    ));

  test("an unintentional exit starts one replacement with the captured environment", () =>
    run((logs) =>
      Effect.gen(function* () {
        const h = yield* harness;
        const first = yield* h.start("/w/alpha", { A: "captured" });
        yield* first.exit(crashed);
        const replacement = yield* h.nextRunner;
        expect(replacement.env).toEqual({ A: "captured" });
        expect(yield* h.call({ operation: "lake-list" }).finished).toEqual([
          { ok: true, result: [] },
        ]);
        yield* h.handshake(replacement, "/w/alpha");
        yield* until(() => (messages(logs).includes("lake recovery settled") ? true : undefined));
        expect(yield* h.call({ operation: "lake-status", workspace: "alpha" }).finished).toEqual([
          {
            ok: true,
            result: {
              path: "/w/alpha",
              name: "alpha",
              ready: true,
              coreVersion,
              lakeWireVersion: 1,
              pid: 2,
            },
          },
        ]);
      }),
    ));

  test("a failed replacement is logged and not retried", () =>
    run((logs) =>
      Effect.gen(function* () {
        const h = yield* harness;
        const first = yield* h.start("/w/alpha");
        yield* first.exit(crashed);
        const replacement = yield* h.nextRunner;
        yield* replacement.reply(
          reply({
            kind: "failed",
            generation: replacement.generation,
            phase: "prepare",
            error: bytes('"boom"'),
          }),
        );
        const failure = "Lake recovery failed for /w/alpha: lake prepare failed: boom";
        yield* until(() => (messages(logs).includes(failure) ? true : undefined));
        yield* tick;
        expect(yield* h.call({ operation: "lake-list" }).finished).toEqual([
          { ok: true, result: [] },
        ]);
        // A later start is a fresh member.
        const started = h.call({ operation: "lake-start", workspace: "/w/alpha", payload: {} });
        const fresh = yield* h.nextRunner;
        expect(fresh.generation).not.toBe(replacement.generation);
        yield* h.handshake(fresh, "/w/alpha");
        expect((yield* started.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("restart drains with reason restart, then starts with the request's environment", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const first = yield* h.start("/w/alpha", { A: "old" });
        const restarted = h.call({
          operation: "lake-restart",
          workspace: "alpha",
          payload: { env: { A: "new" } },
        });
        yield* h.answerDrain(first, "restart");
        const replacement = yield* h.nextRunner;
        expect(replacement.env).toEqual({ A: "new" });
        yield* h.handshake(replacement, "/w/alpha");
        expect((yield* restarted.finished)[0]).toMatchObject({
          ok: true,
          result: { path: "/w/alpha" },
        });
      }),
    ));
});

describe("drain", () => {
  test("an admitted unary call may still finish during the drain", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
        expect(yield* runner.control).toMatchObject({ kind: "drain" });
        exchange.push(
          frameLine({
            kind: "result",
            invocation_id: exchange.invocationId,
            value: "late",
            content_type: "",
          }),
        );
        expect(yield* invoked.finished).toEqual([{ ok: true, result: "late", content_type: "" }]);
        yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
        yield* runner.exit(clean);
        expect((yield* stopped.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("a unary call interrupted by the drain is uncertain, and a new one is not admitted", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
        expect(yield* runner.control).toMatchObject({ kind: "drain" });
        const refused = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        expect(yield* refused.finished).toEqual([
          { ok: false, error: lifecycle("stop", "not-admitted") },
        ]);
        exchange.lose("lake exited");
        expect(yield* invoked.finished).toEqual([
          { ok: false, error: lifecycle("stop", "uncertain") },
        ]);
        yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
        yield* runner.exit(clean);
        expect((yield* stopped.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("a drain ends an open stream with one uncertain terminal after its items", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        const id = exchange.invocationId;
        exchange.push(
          frameLine({ kind: "stream", invocation_id: id }) +
            frameLine({ kind: "item", invocation_id: id, value: { n: 1 } }),
        );
        yield* until(() => (invoked.frames.length === 2 ? true : undefined));
        const restarted = h.call({ operation: "lake-restart", workspace: "alpha", payload: {} });
        expect(yield* invoked.finished).toEqual([
          { protocol_version: 1, request_id: "r2", stream: true },
          { n: 1 },
          {
            protocol_version: 1,
            request_id: "r2",
            done: true,
            success: false,
            error: lifecycle("restart", "uncertain"),
          },
        ]);
        expect(exchange.closed).toBe(true);
        yield* h.answerDrain(runner, "restart");
        yield* h.handshake(yield* h.nextRunner, "/w/alpha");
        expect((yield* restarted.finished)[0]).toMatchObject({ ok: true });
      }),
    ));

  test("a stream end is its success terminal", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        const id = exchange.invocationId;
        exchange.push(
          frameLine({ kind: "stream", invocation_id: id }) +
            frameLine({ kind: "end", invocation_id: id }),
        );
        expect(yield* invoked.finished).toEqual([
          { protocol_version: 1, request_id: "r2", stream: true },
          { protocol_version: 1, request_id: "r2", done: true, success: true, result: null },
        ]);
      }),
    ));

  test("status answers while a drain blocks the lifecycle lock", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.start("/w/alpha");
        const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
        expect(yield* runner.control).toMatchObject({ kind: "drain" });
        const status = yield* h.call({ operation: "status" }).finished;
        expect(status[0]).toMatchObject({
          ok: true,
          result: { pid: 7, lakePids: { "/w/alpha": 1 }, members: [{ path: "/w/alpha" }] },
        });
        // lake-status takes the lifecycle lock, as in Go.
        const lakeStatus = h.call({ operation: "lake-status", workspace: "alpha" });
        yield* tick;
        expect(lakeStatus.done).toBe(false);
        yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
        yield* runner.exit(clean);
        expect((yield* stopped.finished)[0]).toMatchObject({ ok: true });
        expect(yield* lakeStatus.finished).toEqual([botlakeError("unknown workspace: alpha")]);
      }),
    ));
});

describe("disconnect", () => {
  test("read end-of-file aborts an invocation's lake exchange", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        invoked.endInput();
        yield* until(() => (exchange.closed ? true : undefined));
        expect(yield* invoked.finished).toEqual([]);
      }),
    ));

  test("a disconnect during a stream aborts its exchange", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const invoked = h.call({ operation: "invoke", workspace: "alpha", payload: {} });
        const exchange = yield* h.exchange(0);
        exchange.push(frameLine({ kind: "stream", invocation_id: exchange.invocationId }));
        yield* until(() => (invoked.frames.length === 1 ? true : undefined));
        yield* Effect.promise(() => invoked.disconnect());
        exchange.push(frameLine({ kind: "item", invocation_id: exchange.invocationId, value: 1 }));
        yield* until(() => (exchange.closed ? true : undefined));
      }),
    ));

  test("read end-of-file does not abandon other operations", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.start("/w/alpha");
        const listed = h.call(
          { operation: "process.list-owned", workspace: "/w/alpha", payload: { owner: "o" } },
          "EOF",
        );
        expect(yield* listed.finished).toEqual([{ ok: true, result: { processes: [] } }]);
      }),
    ));
});

describe("shutdown", () => {
  test("drains lakes in parallel while process requests answer, then stops custody", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const alpha = yield* h.start("/w/alpha");
        const beta = yield* h.start("/w/beta");
        expect(yield* h.call({ operation: "stop" }).finished).toEqual([
          { ok: true, result: { stopping: true } },
        ]);
        yield* h.supervisor.stopRequested;
        const shutdown = yield* Effect.forkChild(h.supervisor.shutdown);
        // Both drains are written before either lake answers.
        expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "stop" });
        expect(yield* beta.control).toMatchObject({ kind: "drain", reason: "stop" });
        const listed = h.call({
          operation: "process.list-owned",
          workspace: "/w/alpha",
          payload: { owner: "o" },
        });
        expect((yield* listed.finished)[0]).toMatchObject({ ok: true });
        const refused = h.call({ operation: "lake-start", workspace: "/w/gamma", payload: {} });
        yield* tick;
        expect(h.custodyEvents).not.toContain("shutdown");
        for (const runner of [alpha, beta]) {
          yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
          yield* runner.exit(clean);
        }
        yield* Fiber.join(shutdown);
        expect(h.custodyEvents).toEqual([
          "open /w/alpha",
          "open /w/beta",
          "process.list-owned /w/alpha",
          "shutdown",
        ]);
        expect(yield* refused.finished).toEqual([botlakeError("supervisor is stopping")]);
        // Shutdown has one owner: a second call waits for the same result.
        yield* h.supervisor.shutdown;
      }),
    ));

  test("a crash after the shutdown gate closes is not recovered", () =>
    run((logs) =>
      Effect.gen(function* () {
        const h = yield* harness;
        const alpha = yield* h.start("/w/alpha");
        // A start in progress holds the lifecycle lock, so shutdown waits with its gate closed.
        const started = h.call({ operation: "lake-start", workspace: "/w/beta", payload: {} });
        const beta = yield* h.nextRunner;
        const shutdown = yield* Effect.forkChild(h.supervisor.shutdown);
        yield* tick;
        yield* alpha.exit(crashed);
        yield* tick;
        yield* h.handshake(beta, "/w/beta");
        expect((yield* started.finished)[0]).toMatchObject({ ok: true });
        yield* h.answerDrain(beta);
        yield* Fiber.join(shutdown);
        expect(messages(logs)).not.toContain("lake recovery settled");
        expect(yield* h.call({ operation: "lake-list" }).finished).toEqual([
          { ok: true, result: [] },
        ]);
      }),
    ));

  test("a restart in progress does not start its replacement once shutdown begins", () =>
    run(() =>
      Effect.gen(function* () {
        const h = yield* harness;
        const alpha = yield* h.start("/w/alpha");
        const restarted = h.call({ operation: "lake-restart", workspace: "alpha", payload: {} });
        expect(yield* alpha.control).toMatchObject({ kind: "drain", reason: "restart" });
        const shutdown = yield* Effect.forkChild(h.supervisor.shutdown);
        yield* tick;
        yield* alpha.reply(reply({ kind: "stopped", generation: alpha.generation }));
        yield* alpha.exit(clean);
        expect(yield* restarted.finished).toEqual([botlakeError("supervisor is stopping")]);
        yield* Fiber.join(shutdown);
        expect(h.custodyEvents).toEqual(["open /w/alpha", "open /w/alpha", "shutdown"]);
      }),
    ));
});

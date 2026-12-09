import { expect, test } from "bun:test";

import { Effect, Fiber, Option, Tracer } from "effect";

import { CallerGone } from "../src/ports/listener.ts";
import { bytes } from "./lake/support.ts";
import { crashed, frameLine, harness, run, until } from "./supervisor-harness.ts";

const traceId: unknown = expect.stringMatching(/^[a-f0-9]{32}$/u);
const spanId: unknown = expect.stringMatching(/^[a-f0-9]{16}$/u);

test("dispatch and invoke spans end at the flushed opener, independent of item count", () => {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });
  return run((logs) =>
    Effect.gen(function* () {
      const h = yield* harness;
      const member = yield* h.start("/w/alpha");
      let expectedCount: number | undefined;
      for (const [index, count] of [1, 1_000].entries()) {
        const before = spans.length;
        const frameCount = { written: 0 };
        const releaseOpener = Promise.withResolvers<void>();
        const openerWriting = Promise.withResolvers<void>();
        const requestId = `trace-${count}`;
        const done = yield* Effect.forkChild(
          h.supervisor.handle(
            bytes(
              JSON.stringify({
                protocol_version: 1,
                request_id: requestId,
                operation: "invoke",
                workspace: "/w/alpha",
                payload: { name: "test", input: {} },
              }),
            ),
            {
              readEOF: Effect.never,
              hasReadEOF: () => false,
              bufferedBytes: () => 0,
              write: () =>
                Effect.promise(async () => {
                  if (frameCount.written++ === 0) {
                    openerWriting.resolve();
                    await releaseOpener.promise;
                  } else if (frameCount.written === 2) {
                    expect(spans.slice(before).map((span) => span.status)).toMatchObject([
                      { _tag: "Ended" },
                      { _tag: "Ended" },
                    ]);
                  }
                }),
            },
          ),
        );
        const lake = yield* h.exchange(index);
        const frame = (kind: string, value?: number) =>
          frameLine({ kind, invocation_id: lake.invocationId, value });
        // Items already in the opener's chunk must still be written outside the spans.
        lake.push(
          frame("stream") +
            Array.from({ length: count }, (_, n) => frame("item", n)).join("") +
            frame("bogus"),
        );
        lake.end();
        yield* Effect.raceFirst(
          Effect.promise(() => openerWriting.promise),
          Fiber.join(done).pipe(Effect.andThen(Effect.die(new Error(JSON.stringify(logs))))),
        );
        expect(spans.slice(before).map((span) => span.status)).toMatchObject([
          { _tag: "Started" },
          { _tag: "Started" },
        ]);
        releaseOpener.resolve();
        yield* Fiber.join(done);
        expect(frameCount.written).toBe(count + 1);
        const created = spans.slice(before);
        expectedCount ??= created.length;
        expect(created).toHaveLength(expectedCount);
        expect(created.map((span) => span.name)).toEqual(["supervisor.dispatch", "invoke.open"]);
        const [dispatch, open] = created;
        if (dispatch === undefined || open === undefined) throw new Error("missing invoke spans");
        expect(Option.isNone(dispatch.parent)).toBe(true);
        expect(Option.getOrThrow(open.parent).spanId).toBe(dispatch.spanId);
        expect(dispatch.attributes.get("operation")).toBe("invoke");
        expect(dispatch.attributes.get("request_id")).toBe(requestId);
        expect(open.attributes.get("member")).toBe("/w/alpha");
        expect(open.attributes.get("generation")).toBe(member.generation);
        expect(open.attributes.get("invocation_id")).toBe(lake.invocationId);
        expect(logs).toContainEqual(
          expect.objectContaining({
            message: "relay anomaly; response ended without a terminal frame",
            request_id: requestId,
            trace_id: open.traceId,
            span_id: open.spanId,
          }),
        );
      }
    }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
  );
});

test("JSON request logs use IDs from the live request span", () => {
  const requestSpans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      if (span.name === "supervisor.dispatch") requestSpans.push(span);
      return span;
    },
  });
  return run((logs) =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.callRaw(bytes("{malformed}\n")).finished;
      const [span] = requestSpans;
      if (span === undefined) throw new Error("missing dispatch span");
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: "malformed supervisor request",
          trace_id: span.traceId,
          span_id: span.spanId,
        }),
      );
    }).pipe(Effect.provideService(Tracer.Tracer, tracer)),
  );
});

test("autonomous member exit and replacement events have their own log correlation", () =>
  run((logs) =>
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.start("/w/alpha");
      const beforeCrash = logs.length;
      yield* runner.exit(crashed);
      yield* h.nextRunner;
      yield* until(() =>
        logs
          .slice(beforeCrash)
          .find(
            (line) =>
              typeof line === "object" &&
              line !== null &&
              "event" in line &&
              line.event === "SPAWNED",
          ),
      );
      for (const event of ["EXIT", "SPAWNED"])
        expect(logs.slice(beforeCrash)).toContainEqual(
          expect.objectContaining({
            event,
            message: "lake transition",
            trace_id: traceId,
            span_id: spanId,
          }),
        );
    }),
  ));

test("a rejected opener write logs the admitted invocation rather than only the dispatch IDs", () =>
  run((logs) =>
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.start("/w/alpha");
      const done = yield* Effect.forkChild(
        h.supervisor.handle(
          bytes(
            JSON.stringify({
              protocol_version: 1,
              request_id: "write-failure",
              operation: "invoke",
              workspace: "/w/alpha",
              payload: {},
            }),
          ),
          {
            readEOF: Effect.never,
            hasReadEOF: () => false,
            bufferedBytes: () => 0,
            write: () => Effect.fail(new CallerGone({ cause: new Error("closed") })),
          },
        ),
      );
      const lake = yield* h.exchange(0);
      lake.push(frameLine({ kind: "stream", invocation_id: lake.invocationId }));
      yield* Fiber.join(done);
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: "caller disconnected before the reply was written",
          request_id: "write-failure",
          member: "/w/alpha",
          generation: runner.generation,
          invocation_id: lake.invocationId,
          trace_id: traceId,
          span_id: spanId,
        }),
      );
    }),
  ));

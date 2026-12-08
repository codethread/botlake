import { expect, test } from "bun:test";

import { Effect, Option, Tracer } from "effect";

import { bytes } from "./lake/support.ts";
import { frameLine, harness, run } from "./supervisor-harness.ts";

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
        const signal = yield* Effect.abortSignal;
        const done = h.supervisor.handle(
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
            readEOF: signal,
            disconnected: signal,
            async write() {
              if (frameCount.written++ === 0) {
                openerWriting.resolve();
                await releaseOpener.promise;
              } else if (frameCount.written === 2) {
                expect(spans.slice(before).map((span) => span.status)).toMatchObject([
                  { _tag: "Ended" },
                  { _tag: "Ended" },
                ]);
              }
            },
          },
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
        yield* Effect.promise(() =>
          Promise.race([
            openerWriting.promise,
            done.then(() => {
              throw new Error(JSON.stringify(logs));
            }),
          ]),
        );
        expect(spans.slice(before).map((span) => span.status)).toMatchObject([
          { _tag: "Started" },
          { _tag: "Started" },
        ]);
        releaseOpener.resolve();
        yield* Effect.promise(() => done);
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

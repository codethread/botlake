import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Tracer from "effect/Tracer";

export interface TraceStats {
  readonly enabled: boolean;
  /** Queue overflow only, not an estimate of delivery or total loss. */
  readonly droppedSpans: number;
  readonly failedHttpAttempts: number;
  readonly lastFailure: {
    readonly category: "http-status" | "timeout" | "transport";
    readonly at: number;
  } | null;
}

export const TraceExport = Context.Reference("botlake/TraceExport", {
  defaultValue: (): { inspect: () => TraceStats; flush: Effect.Effect<void> } => ({
    inspect: () => ({ enabled: false, droppedSpans: 0, failedHttpAttempts: 0, lastFailure: null }),
    flush: Effect.void,
  }),
});

/** Copy identifiers rather than retaining a span after an opener. */
export function traceIds(span: Tracer.AnySpan) {
  return { trace_id: span.traceId, span_id: span.spanId };
}

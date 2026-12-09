import { ConfigProvider, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability";

import { TraceExport, type TraceStats } from "../ports/tracing.ts";

/** Only the opt-in start path imports this module. No network calls run in the serving fiber. */
export function traceExportLayer(url: string, serviceVersion: string) {
  let droppedSpans = 0;
  let failedHttpAttempts = 0;
  let lastFailure: TraceStats["lastFailure"] = null;
  const failed = (category: NonNullable<TraceStats["lastFailure"]>["category"]) => {
    failedHttpAttempts++;
    lastFailure = { category, at: Date.now() };
  };
  const fetchWithDeadline: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const deadline = AbortSignal.timeout(250);
      const shutdown = init?.signal;
      const signal =
        shutdown !== undefined && shutdown !== null
          ? AbortSignal.any([shutdown, deadline])
          : deadline;
      try {
        const response = await fetch(input, { ...init, signal, redirect: "manual" });
        if (!response.ok) failed("http-status");
        return response;
      } catch (error) {
        if (shutdown?.aborted !== true || signal.reason !== shutdown.reason)
          failed(deadline.aborted && signal.reason === deadline.reason ? "timeout" : "transport");
        throw error;
      }
    },
    fetch,
  );
  return Layer.effect(
    TraceExport,
    Effect.map(OtlpExporter.Flusher, ({ flush }) => ({
      flush,
      inspect: () => ({ enabled: true, droppedSpans, failedHttpAttempts, lastFailure }),
    })),
  ).pipe(
    Layer.provideMerge(
      OtlpTracer.layer({
        url,
        resource: { serviceName: "botlake", serviceVersion },
        maxBatchSize: 64,
        maxQueueSize: 256,
        concurrency: 1,
        exportInterval: "1 second",
        shutdownTimeout: 0,
        onDrop(count) {
          droppedSpans += count;
        },
      }),
    ),
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchWithDeadline)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  );
}

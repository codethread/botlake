import type * as Clock from "effect/Clock";

import { inspectIdentity, inspectPath, inspectionSampleLimit } from "./inspection-limits.ts";

type Phase = "admitted" | "awaiting-response" | "awaiting-frame" | "relaying" | "terminal";

type Identity = {
  readonly workspace: string;
  readonly generation: string;
  readonly requestId: string;
  readonly invocationId: string;
};

interface Sample extends Identity {
  readonly started: bigint;
  phase: Phase;
  streaming: boolean;
  blockedOnReader: boolean;
}

/** Keep totals across all relays, but retain metadata for only a bounded sample. */
export function invocationInspection(clock: Clock.Clock) {
  const samples = new Map<string, Sample>();
  let inFlight = 0;
  let bufferedBytes = 0;
  return {
    admit({ workspace, generation, requestId, invocationId }: Identity) {
      inFlight++;
      let bytes = 0;
      const sample: Sample | undefined =
        samples.size < inspectionSampleLimit
          ? {
              workspace: inspectPath(workspace),
              generation: inspectIdentity(generation),
              requestId: inspectIdentity(requestId),
              invocationId: inspectIdentity(invocationId),
              started: clock.monotonicTimeNanosUnsafe(),
              phase: "admitted",
              streaming: false,
              blockedOnReader: false,
            }
          : undefined;
      if (sample !== undefined) samples.set(invocationId, sample);
      return {
        phase(phase: Phase) {
          if (sample !== undefined) sample.phase = phase;
        },
        streaming() {
          if (sample !== undefined) sample.streaming = true;
        },
        backpressure(this: void, blocked: boolean) {
          if (sample !== undefined) sample.blockedOnReader = blocked;
        },
        buffered(size: number) {
          bufferedBytes += size - bytes;
          bytes = size;
        },
        finish() {
          inFlight--;
          bufferedBytes -= bytes;
          samples.delete(invocationId);
        },
      };
    },
    inspect() {
      const now = clock.monotonicTimeNanosUnsafe();
      return {
        inFlight,
        omitted: inFlight - samples.size,
        bufferedBytes,
        sample: Array.from(samples.values(), (item) => ({
          workspace: item.workspace,
          generation: item.generation,
          requestId: item.requestId,
          invocationId: item.invocationId,
          ageMs: Number((now - item.started) / 1_000_000n),
          phase: item.phase,
          streaming: item.streaming,
          // Waiting for upstream data, not a test of liveness or a timeout.
          quiet: item.phase === "awaiting-response" || item.phase === "awaiting-frame",
          blockedOnReader: item.blockedOnReader,
        })),
      };
    },
  };
}

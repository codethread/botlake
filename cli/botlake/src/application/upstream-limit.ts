import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { LakeBytes, LakeRequestFailed, LakeTransport } from "../ports/lake-transport.ts";

/**
 * Open exchanges the supervisor holds across all lakes. Each holds a caller's connection and a
 * lake connection, and quiet streams stay open for days; this cap keeps descriptors bounded and
 * makes the refusal visible instead of leaving a caller waiting.
 */
export const defaultUpstreamLimit = 1024;

/** The supervisor already holds its limit of open lake exchanges; the invocation was not sent. */
export class UpstreamSaturated extends Data.TaggedError("UpstreamSaturated")<{
  readonly limit: number;
}> {
  override get message(): string {
    return `supervisor holds its limit of ${this.limit} open lake invocations; this invocation was not delivered`;
  }
}

/** What `inspect` reports for upstream exchanges. */
export interface UpstreamGauge {
  readonly open: number;
  readonly limit: number;
  /** Invocations refused at the limit since the supervisor started. */
  readonly refused: number;
}

export interface CountedTransport {
  readonly post: (
    socket: string,
    body: Uint8Array,
  ) => Effect.Effect<LakeBytes, LakeRequestFailed | UpstreamSaturated, Scope.Scope>;
  readonly gauge: () => UpstreamGauge;
}

/**
 * Counts exchanges from before the request until the caller's scope closes, and refuses one
 * beyond `limit` before anything reaches the transport.
 */
export function countedTransport(
  transport: LakeTransport,
  limit = defaultUpstreamLimit,
): CountedTransport {
  let open = 0;
  let refused = 0;
  const slot = Effect.acquireRelease(
    Effect.suspend(() => {
      if (open >= limit) {
        refused += 1;
        return Effect.fail(new UpstreamSaturated({ limit }));
      }
      open += 1;
      return Effect.void;
    }),
    () => Effect.sync(() => (open -= 1)),
  );
  return {
    post: (socket, body) => Effect.andThen(slot, transport.post(socket, body)),
    gauge: () => ({ open, limit, refused }),
  };
}

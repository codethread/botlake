import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { LakeStreamLost } from "./lake-stream-lost.ts";

/**
 * Carries one invocation to a lake's HTTP socket: `POST /v1/invoke` with the given body, then the
 * reply's bytes as they arrive. The caller's scope owns the exchange and is its abort signal:
 * closing the scope ends the exchange before headers or mid-stream, and is the only way it ends
 * early. There is no keep-alive, timeout, redirect or retry.
 */
export interface LakeTransportPort {
  readonly post: (
    socket: string,
    body: Uint8Array,
    /** Registers a synchronous gauge for this exchange's queued bytes, excluding kernel buffers. */
    observeBuffer?: (read: () => number) => void,
  ) => Effect.Effect<LakeBytes, LakeRequestFailed, Scope.Scope>;
}

/** A 200 reply's body. It fails only after emitting every byte that arrived. */
export type LakeBytes = Stream.Stream<Uint8Array, LakeStreamLost>;

/**
 * No reply to relay: the lake answered other than 200 (`lake rejected invocation: …`, as Go
 * words it), or no headers arrived because the socket refused or the lake went away.
 */
export class LakeRequestFailed extends Data.TaggedError("LakeRequestFailed")<{
  readonly message: string;
  /** The lake's status, when it answered. */
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export const LakeTransport = Context.Service<LakeTransportPort>("botlake/LakeTransport");

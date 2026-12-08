import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

export class CallerGone extends Data.TaggedError("CallerGone")<{ readonly cause: unknown }> {}

export type Writer = (
  bytes: Uint8Array,
  backpressure?: (blocked: boolean) => void,
) => Effect.Effect<void, CallerGone>;

/** Read EOF is a half-close, not a write failure. Its meaning belongs to the operation. */
export interface Reply {
  readonly readEOF: Effect.Effect<void>;
  readonly hasReadEOF: () => boolean;
  /** Reply bytes waiting in user space; excludes the kernel send buffer. */
  readonly bufferedBytes: () => number;
  /** Await each write before producing the next frame. A failed write abandons the reply. */
  readonly write: Writer;
}

/** Returning flushes the reply; interruption ends the connection without waiting for a flush. */
export type HandleRequest = (line: Uint8Array, reply: Reply) => Effect.Effect<void>;

export interface ListenerStats {
  readonly connections: number;
  readonly handlers: number;
  /** Partial request bytes and queued reply bytes; excludes kernel buffers. */
  readonly bufferedBytes: number;
}

/** The caller owns the bound socket. Stale-path removal belongs to the lease owner. */
export interface BoundListener {
  inspect(): ListenerStats;
  /**
   * Running close stops accepting and unlinks the bound path before yielding. Then it interrupts
   * handlers and closes their sockets without joining custody work.
   */
  readonly close: Effect.Effect<void>;
}

export type Listen = (
  path: string,
  handle: HandleRequest,
  /** Unexpected server/handler failure, not a peer disconnect. */
  onFailure: (cause: Cause.Cause<unknown>) => void,
) => Effect.Effect<BoundListener, Error>;

export const Listener = Context.Service<Listen>("botlake/Listener");

export const ListenerInspection = Context.Service<() => ListenerStats>(
  "botlake/ListenerInspection",
);

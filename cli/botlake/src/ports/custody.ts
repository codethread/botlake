import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

export interface ActiveProcess {
  readonly owner: string;
  readonly key: string;
  readonly handle: string;
}

/** Custody refused or could not complete a call. `message` is what the wire error frame carries. */
export class CustodyFailed extends Data.TaggedError("CustodyFailed")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * One workspace's process custody. Rust owns every `process.*` schema, record and tree; this
 * relays bytes and holds no process state.
 */
export interface CustodyHandle {
  /**
   * `payload` is the request as it arrived and the reply is the result JSON. Both `payload` and
   * `env` are copied during the call. Interrupting the caller abandons the reply only: the operation
   * and any cleanup it started run to completion.
   */
  readonly request: (
    op: string,
    payload: Uint8Array,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<Uint8Array, CustodyFailed>;
  readonly activeProcesses: Effect.Effect<readonly ActiveProcess[], CustodyFailed>;
  /** null while healthy. A fault refuses launches; existing children stay observable and cancellable. */
  readonly fault: Effect.Effect<string | null, CustodyFailed>;
  /**
   * Terminates every custody tree and refuses later launches. Idempotent, and interrupting a
   * caller abandons the wait only: call again to wait for the same shutdown.
   */
  readonly shutdown: Effect.Effect<void, CustodyFailed>;
}

export interface CustodyPort {
  /**
   * Custody lasts for the supervisor's lifetime and survives lake restarts, so a handle has no
   * scope. The application's shutdown owner calls `shutdown`. A supervisor that dies without an
   * orderly stop must not, so nothing here finalizes on its own.
   */
  readonly open: (root: string) => Effect.Effect<CustodyHandle, CustodyFailed>;
}

export class Custody extends Context.Service<Custody, CustodyPort>()("botlake/Custody") {}

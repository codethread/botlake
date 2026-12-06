import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ActiveProcess } from "../domain/custody-status.ts";
export type { ActiveProcess } from "../domain/custody-status.ts";

/**
 * One workspace's process custody. Rust owns every `process.*` schema, record and tree; this
 * relays bytes and holds no process state.
 */
export interface CustodyHandle {
  /**
   * `payload` is the request as it arrived (unshared storage) and the reply is the result JSON. Both `payload` and
   * `env` are copied during the call. Interrupting the caller abandons the reply only: the operation
   * and any cleanup it started run to completion.
   */
  readonly request: (
    op: string,
    payload: Uint8Array,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<Uint8Array, Error>;
  readonly activeProcesses: Effect.Effect<readonly ActiveProcess[], Error>;
  /** null while healthy. A fault refuses launches; existing children stay observable and cancellable. */
  readonly fault: Effect.Effect<string | null, Error>;
  /**
   * Terminates every custody tree and refuses later launches. Idempotent, and interrupting a
   * caller abandons the wait only: call again to wait for the same shutdown.
   */
  readonly shutdown: Effect.Effect<void, Error>;
}

export interface CustodyPort {
  /**
   * Custody lasts for the supervisor's lifetime and survives lake restarts, so a handle has no
   * scope. The application's shutdown owner calls `shutdown`. A supervisor that dies without an
   * orderly stop must not, so nothing here finalizes on its own.
   */
  readonly open: (root: string) => Effect.Effect<CustodyHandle, Error>;
}

export class Custody extends Context.Service<Custody, CustodyPort>()("botlake/Custody") {}

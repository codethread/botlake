import type * as Effect from "effect/Effect";

import type { CustodySnapshot } from "../domain/custody-status.ts";

/**
 * Process custody: one instance per canonical workspace path, for the supervisor's lifetime, so
 * processes outlive lake restarts. Requests carry `process.*` payload bytes as they arrived and
 * return the result's bytes; the adapter owns decoding. A caller that goes away abandons only its
 * reply: reservations, fences and cleanup continue.
 */
export interface WorkspaceCustodies {
  /** Opens the workspace's instance unless it has one. Called before its lake spawns. */
  readonly open: (workspace: string) => Effect.Effect<void, Error>;
  /** One `process.*` request. Fails with Go's message when the workspace has no instance. */
  readonly request: (
    workspace: string,
    operation: string,
    payload: Uint8Array | undefined,
  ) => Effect.Effect<Uint8Array, Error>;
  /** `status.activeProcesses`: nonterminal processes by canonical path, omitting empty ones. */
  readonly snapshot: Effect.Effect<CustodySnapshot>;
  /** Fatal exit only. Fence new launches and report live handles without signalling any tree. */
  readonly logLive: Effect.Effect<void>;
  /** Terminates every instance's processes. Only orderly shutdown calls it. */
  readonly shutdown: Effect.Effect<void>;
}

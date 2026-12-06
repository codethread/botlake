import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { DrainReason } from "../domain/wire/client.ts";
import type { LakeReply } from "../domain/wire/lake.ts";

export interface MemberExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly forced: boolean;
  readonly phase: string;
  readonly lease: "available" | "busy" | "unknown";
  readonly leaseError?: string;
  /** Cleanup failures do not erase a proven exit. The error is also logged. */
  readonly artifactError?: string;
  readonly logPath: string | null;
}

/** All handles refer to this member generation, never to the other members of its host. */
export interface HostedMember {
  readonly generation: string;
  readonly socket: string;
  readonly pid: number;
  /** Discard a stalled generation. Await exited for proof, never the signal alone. */
  readonly kill: Effect.Effect<void, Error>;
  /** Interrupting a write once started does not retract the control. A reply proves delivery. */
  readonly activate: Effect.Effect<void, Error>;
  /** Sends the drain control and ends the member's control input. */
  readonly drain: (reason: DrainReason, finishMs: number) => Effect.Effect<void, Error>;
  /** One reader. null is clean EOF; decode and transport failures stay errors. */
  readonly nextReply: Effect.Effect<LakeReply | null, Error>;
  /** Completed only after the member is gone. Keep lease uncertainty distinct from log cleanup. */
  readonly exited: Effect.Effect<MemberExit, Error>;
}

export interface LakeHostPort {
  /** The member scope outlives the start request. Closing it discards and awaits the member. */
  readonly start: (
    workspace: string,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<HostedMember, Error, Scope.Scope>;
}

export class LakeHost extends Context.Service<LakeHost, LakeHostPort>()("botlake/LakeHost") {}

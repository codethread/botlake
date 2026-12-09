import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Result from "effect/Result";

import type { UncertainJobExit } from "./uncertain-job-exit.ts";

export interface JobSpec {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Bytes in ordinary (not shared) storage, snapshotted at admission. */
  readonly stdin: Uint8Array;
  readonly timeoutMs: number;
  /** Each `source` descriptor is duplicated onto `target` in the child. The caller keeps and closes `source`. */
  readonly fds: readonly { readonly source: number; readonly target: number }[];
}

export interface JobExit {
  readonly code: number;
  readonly signal?: string;
  /** The deadline or an interrupt sent the job's process group a kill. */
  readonly killed: boolean;
}

export type ObserveUncertainExit = (error: UncertainJobExit) => void;

export interface JobsPort {
  /**
   * Runs one child in its own process group and takes no custody reservation. The exit is the
   * reaped leader's; a natural exit does not prove the group is empty. Interrupting the caller
   * sends the group a kill and waits for the leader before the interruption completes. If that wait
   * fails, the failure joins the interruption's cause rather than being dropped. The observer
   * runs before an unconfirmed exit settles, even if the requesting effect was interrupted.
   */
  readonly run: (
    spec: JobSpec,
    observeUncertainExit?: ObserveUncertainExit,
  ) => Effect.Effect<JobExit, Error>;
}

/** Captures stdout and stderr in order, including output written before a job failed. */
export interface CapturedJobsPort {
  readonly run: (
    spec: Omit<JobSpec, "fds">,
    observeUncertainExit: ObserveUncertainExit,
  ) => Effect.Effect<
    { readonly exit: Result.Result<JobExit, Error>; readonly output: string },
    Error
  >;
}

export class Jobs extends Context.Service<Jobs, JobsPort>()("botlake/Jobs") {}

export const CapturedJobs = Context.Service<CapturedJobsPort>("botlake/CapturedJobs");

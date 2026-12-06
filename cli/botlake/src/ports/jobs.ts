import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

export interface JobSpec {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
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

/**
 * The job could not start, or its leader's exit could not be established so its group's status is
 * unknown. A job that ran and exited, however it ended, is a `JobExit`.
 */
export class JobFailed extends Data.TaggedError("JobFailed")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface JobsPort {
  /**
   * Runs one child in its own process group and takes no custody reservation. The exit is the
   * reaped leader's; a natural exit does not prove the group is empty. Interrupting the caller
   * sends the group a kill and waits for the leader before the interruption completes. If that wait
   * fails, the failure joins the interruption's cause rather than being dropped.
   */
  readonly run: (spec: JobSpec) => Effect.Effect<JobExit, JobFailed>;
}

export class Jobs extends Context.Service<Jobs, JobsPort>()("botlake/Jobs") {}

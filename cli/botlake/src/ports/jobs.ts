import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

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

export interface JobsPort {
  /**
   * Runs one child in its own process group and takes no custody reservation. The exit is the
   * reaped leader's; a natural exit does not prove the group is empty. Interrupting the caller
   * sends the group a kill and waits for the leader before the interruption completes. If that wait
   * fails, the failure joins the interruption's cause rather than being dropped.
   */
  readonly run: (spec: JobSpec) => Effect.Effect<JobExit, Error>;
}

export class Jobs extends Context.Service<Jobs, JobsPort>()("botlake/Jobs") {}

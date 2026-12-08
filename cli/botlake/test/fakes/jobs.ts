import * as Layer from "effect/Layer";

import { nativeJobs } from "../../src/adapters/jobs.ts";
import { Jobs, type JobExit, type JobSpec } from "../../src/ports/jobs.ts";

/** One job the fake started. The test plays the child and its process group through it. */
export interface FakeJob {
  /** Copied when the job started, as the addon copies it. */
  readonly spec: JobSpec;
  readonly cancelled: boolean;
  /** False once the leader has exited or failed, or a cancel has completed. */
  readonly running: boolean;
  exit(result: Pick<JobExit, "code"> & Partial<JobExit>): void;
  /** Reject before a child was spawned. */
  fail(message: string): void;
  /** Reject after a child spawned without being able to confirm its exit. */
  failWait(message: string): void;
  /** Completes a cancel held by `holdCancel`. */
  finishCancel(): void;
}

export interface FakeJobs {
  readonly jobs: readonly FakeJob[];
  /** Provides this fake as `Jobs`. */
  readonly layer: Layer.Layer<Jobs>;
}

/**
 * In-memory `JobsPort`: the real adapter over a scripted addon. A cancelled job exits killed at
 * once, or only on `finishCancel` (or `exit`/`fail`) when `holdCancel` is set, to show callers waiting.
 */
export function fakeJobs({ holdCancel = false }: { holdCancel?: boolean } = {}): FakeJobs {
  const jobs: FakeJob[] = [];
  const port = nativeJobs(() => ({
    newJobCancel() {
      return { started: false, cancel: () => {} };
    },
    runOwnedJob(spec, cancel) {
      const run = Promise.withResolvers<JobExit>();
      let cancelled = false;
      let running = true;
      const killed: JobExit = { code: -1, signal: "killed", killed: true };
      const job: FakeJob = {
        spec: structuredClone({ ...spec, stdin: new Uint8Array(spec.stdin) }),
        get cancelled() {
          return cancelled;
        },
        get running() {
          return running;
        },
        exit(result) {
          running = false;
          run.resolve({ killed: false, ...result });
        },
        fail(message) {
          running = false;
          run.reject(new Error(message));
        },
        failWait(message) {
          Object.assign(cancel, { started: true });
          job.fail(message);
        },
        finishCancel() {
          job.exit(killed);
        },
      };
      cancel.cancel = () => {
        if (!running) return;
        cancelled = true;
        if (!holdCancel) job.finishCancel();
      };
      jobs.push(job);
      return run.promise;
    },
  }));
  return { jobs, layer: Layer.succeed(Jobs, port) };
}

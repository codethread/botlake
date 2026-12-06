import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { JobFailed, type JobSpec, type JobsPort } from "../ports/jobs.ts";
import { type Native, loadNative } from "./native.ts";

function failed(cause: unknown): JobFailed {
  return new JobFailed({ message: cause instanceof Error ? cause.message : String(cause), cause });
}

function start(native: Pick<Native, "newJobCancel" | "runOwnedJob">, spec: JobSpec) {
  const cancel = native.newJobCancel();
  const exit = native.runOwnedJob(spec, cancel);
  let done = false;
  // A second observer, so a rejection nobody is awaiting yet is never unhandled.
  const settled = exit.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return {
    exit,
    /** Kill unless finished, then wait for the leader. Rejects with the native failure, if any. */
    async stop() {
      try {
        if (!done) cancel.cancel();
      } finally {
        await settled;
      }
      await exit;
    },
  };
}

export function nativeJobs(
  load: () => Pick<Native, "newJobCancel" | "runOwnedJob"> = loadNative,
): JobsPort {
  return {
    run: (spec) =>
      Effect.acquireUseRelease(
        Effect.try({ try: () => start(load(), spec), catch: failed }),
        (job) => Effect.tryPromise({ try: () => job.exit, catch: failed }),
        // Uninterruptible. A job that completed or failed on its own has nothing left to stop and
        // already reported; an interrupted one must be killed and its failure to stop reported.
        (job, exit) =>
          Exit.hasInterrupts(exit)
            ? Effect.tryPromise({ try: () => job.stop(), catch: failed })
            : Effect.void,
      ),
  };
}

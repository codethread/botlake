import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { Jobs, type JobSpec, type JobsPort, type ObserveUncertainExit } from "../ports/jobs.ts";
import { UncertainJobExit } from "../ports/uncertain-job-exit.ts";
import { asError } from "./io.ts";
import { type Native, loadNative } from "./native.ts";

class NativeJobFailure extends Error {
  readonly _tag = "NativeJobFailure";

  constructor(cause: unknown) {
    super(asError(cause).message, { cause });
  }
}

function jobFailure(cause: unknown): UncertainJobExit | NativeJobFailure {
  return cause instanceof UncertainJobExit ? cause : new NativeJobFailure(cause);
}

function start(
  native: Pick<Native, "newJobCancel" | "runOwnedJob">,
  spec: JobSpec,
  observeUncertainExit: ObserveUncertainExit | undefined,
) {
  const cancel = native.newJobCancel();
  const exit = native.runOwnedJob(spec, cancel).catch((cause: unknown) => {
    const error = asError(cause);
    if (!cancel.started) throw error;
    const uncertain = new UncertainJobExit(error);
    // Runs before all JS waiters, including an interrupted caller's cleanup.
    observeUncertainExit?.(uncertain);
    throw uncertain;
  });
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
    run: Effect.fn("jobs.run")((spec: JobSpec, observeUncertainExit?: ObserveUncertainExit) =>
      Effect.acquireUseRelease(
        Effect.try({ try: () => start(load(), spec, observeUncertainExit), catch: jobFailure }),
        (job) => Effect.tryPromise({ try: () => job.exit, catch: jobFailure }),
        // Uninterruptible. A job that completed or failed on its own has nothing left to stop and
        // already reported; an interrupted one must be killed and its failure to stop reported.
        (job, exit) =>
          Exit.hasInterrupts(exit)
            ? Effect.tryPromise({ try: () => job.stop(), catch: jobFailure })
            : Effect.void,
      ),
    ),
  };
}

export const nativeJobsLayer = Layer.succeed(Jobs, nativeJobs());

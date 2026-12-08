import { Effect, Exit, Fiber, Layer, Option, Result } from "effect";

import { CapturedJobs, Jobs, type CapturedJobsPort, type JobsPort } from "../ports/jobs.ts";
import { SupervisorEnv } from "../ports/supervisor-env.ts";
import { lookPath } from "./go-path.ts";
import { openInstallOutput } from "./install-output.ts";
import { IoError, io } from "./io.ts";

/** Go looks up Bun in the supervisor's PATH, but passes only the caller's environment to it. */
export const installJobsLayer = Layer.effect(
  CapturedJobs,
  Effect.gen(function* () {
    const env = yield* SupervisorEnv;
    const jobs = yield* Jobs;
    return installJobs(jobs, () => env.snapshot()["PATH"]);
  }),
);

function installJobs(jobs: JobsPort, path: () => string | undefined): CapturedJobsPort {
  return captureJobs({
    run: (spec, observeUncertainExit) =>
      io(() => lookPath("bun", path())).pipe(
        Effect.flatMap((bun) =>
          jobs.run({ ...spec, argv: [bun, ...spec.argv.slice(1)] }, observeUncertainExit),
        ),
      ),
  });
}

class InstallOutputTimeout extends Error {
  readonly _tag = "InstallOutputTimeout";
}

/** Both child descriptors write to one pipe, so the reader never has to merge two streams. */
function captureJobs(jobs: JobsPort): CapturedJobsPort {
  return {
    run: (spec, observeUncertainExit) =>
      Effect.acquireUseRelease(
        io(openInstallOutput),
        (capture) => {
          const output = Effect.promise(() => capture.output).pipe(
            Effect.flatMap((result) => Effect.fromResult(result)),
          );
          return Effect.gen(function* () {
            const job = Effect.result(
              jobs.run(
                {
                  ...spec,
                  fds: [
                    { source: capture.writeFd, target: 1 },
                    { source: capture.writeFd, target: 2 },
                  ],
                },
                observeUncertainExit,
              ),
            );
            // On a reader failure, stop the job rather than letting it block writing until its
            // deadline. Own the job outside the race so a failed reap isn't discarded by it.
            const exit = yield* Effect.acquireUseRelease(
              Effect.forkChild(Effect.interruptible(job)),
              (fiber) =>
                Effect.raceFirst(Fiber.join(fiber), output.pipe(Effect.andThen(Effect.never))),
              (fiber, waited) =>
                Exit.isSuccess(waited)
                  ? Effect.void
                  : Fiber.interrupt(fiber).pipe(
                      Effect.andThen(Fiber.await(fiber)),
                      Effect.flatMap((settled) =>
                        Exit.isFailure(settled) &&
                        Exit.hasInterrupts(settled) &&
                        (Exit.hasFails(settled) || Exit.hasDies(settled))
                          ? Effect.failCause(settled.cause)
                          : Effect.void,
                      ),
                    ),
            );
            yield* io(capture.closeWriter);
            const finished = yield* Effect.timeoutOption(output, "2 seconds");
            if (Option.isSome(finished)) return { exit, output: finished.value };
            // Like Go's WaitDelay: a descendant may still own a writer. Preserve an earlier
            // process failure, but don't report a successful install if I/O had to be cut off.
            yield* Effect.tryPromise({
              try: capture.stopReading,
              catch: (cause) => new IoError(cause),
            });
            const partial = yield* output;
            return {
              exit:
                Result.isSuccess(exit) && exit.success.code === 0 && !exit.success.killed
                  ? Result.fail(
                      new InstallOutputTimeout("exec: WaitDelay expired before I/O complete"),
                    )
                  : exit,
              output: partial,
            };
          });
        },
        (capture) =>
          Effect.tryPromise({ try: capture.close, catch: (cause) => new IoError(cause) }),
      ),
  };
}

import { delimiter, isAbsolute, resolve } from "node:path";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import type { CapturedJobsPort, JobsPort } from "../ports/jobs.ts";
import { openInstallOutput } from "./install-output.ts";
import { asError, io } from "./io.ts";
import { nativeJobs } from "./jobs.ts";

/** Go looks up Bun in the supervisor's PATH, but passes only the caller's environment to it. */
export function installJobs(path: () => string | undefined): CapturedJobsPort {
  const jobs = nativeJobs();
  return captureJobs({
    run: (spec, observeUncertainExit) =>
      io(() => findBun(path())).pipe(
        Effect.flatMap((bun) =>
          jobs.run({ ...spec, argv: [bun, ...spec.argv.slice(1)] }, observeUncertainExit),
        ),
      ),
  });
}

function findBun(path: string | undefined): string {
  if (path !== undefined && path !== "") {
    for (const dir of path.split(delimiter)) {
      const bun = Bun.which("bun", { PATH: resolve(dir) });
      if (bun === null) continue;
      if (!isAbsolute(dir))
        throw new Error('exec: "bun": cannot run executable found relative to current directory');
      return bun;
    }
  }
  throw new Error('exec: "bun": executable file not found in $PATH');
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
            yield* Effect.tryPromise({ try: capture.stopReading, catch: asError });
            const partial = yield* output;
            return {
              exit:
                Result.isSuccess(exit) && exit.success.code === 0 && !exit.success.killed
                  ? Result.fail(new Error("exec: WaitDelay expired before I/O complete"))
                  : exit,
              output: partial,
            };
          });
        },
        (capture) => Effect.tryPromise({ try: capture.close, catch: asError }),
      ),
  };
}

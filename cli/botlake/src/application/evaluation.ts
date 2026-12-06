/** One `lake eval` run: its evaluator job against its deadline and the caller's interrupt. */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";

import { Jobs, type JobExit, type JobSpec } from "../ports/jobs.ts";

/** Why the evaluator's process group was killed. */
export type Kill = "deadline" | "interrupt";

/** How an evaluator run ended. */
export type Ending =
  | { readonly kind: "exit"; readonly exit: JobExit }
  /** The job could not start, or its leader's exit could not be established. */
  | { readonly kind: "failed"; readonly error: Error }
  /** The group was killed and its leader reaped. */
  | { readonly kind: "deadline" }
  | { readonly kind: "interrupt" }
  /** The group was sent a kill, but waiting for its leader failed: its state is unknown. */
  | { readonly kind: "stop-failed"; readonly reason: Kill; readonly error: Error };

/**
 * Runs the evaluator until it exits or `interrupted` settles with the monotonic time of the
 * interrupt. The job's own deadline (`spec.timeoutMs`, ending at `deadlineAt`) kills its group
 * natively. An interrupt kills the group and waits for the leader; as in Go's context, an interrupt
 * at or after `deadlineAt` still reports the deadline.
 */
export const runEvaluator = (spec: JobSpec, deadlineAt: number, interrupted: Promise<number>) =>
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const job = yield* Effect.forkChild(jobs.run(spec));
    const first = yield* Effect.raceFirst(
      Fiber.await(job).pipe(Effect.map((exit) => ({ exit }))),
      Effect.promise(() => interrupted).pipe(Effect.map((at) => ({ at }))),
    );
    if ("exit" in first)
      return Exit.match(first.exit, {
        onSuccess: (exit): Ending => (exit.killed ? { kind: "deadline" } : { kind: "exit", exit }),
        onFailure: (cause): Ending => ({ kind: "failed", error: errorOf(cause) }),
      });
    const reason: Kill = first.at >= deadlineAt ? "deadline" : "interrupt";
    yield* Fiber.interrupt(job);
    const stopped = yield* Fiber.await(job);
    // The port joins a failed wait for the leader to the interruption's cause.
    const failure = Exit.isFailure(stopped) ? Cause.findError(stopped.cause) : undefined;
    if (failure !== undefined && Result.isSuccess(failure))
      return { kind: "stop-failed", reason, error: failure.success } satisfies Ending;
    return reason === "deadline"
      ? ({ kind: "deadline" } satisfies Ending)
      : ({ kind: "interrupt" } satisfies Ending);
  });

function errorOf(cause: Cause.Cause<Error>): Error {
  const error = Cause.findError(cause);
  return Result.isSuccess(error) ? error.success : new Error(Cause.pretty(cause));
}

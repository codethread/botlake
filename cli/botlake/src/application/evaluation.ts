/** One `lake eval` run: its evaluator job against Go's deadline and the caller's interrupt. */
import * as Effect from "effect/Effect";

import { Jobs, type JobExit, type JobSpec } from "../ports/jobs.ts";

/** How an evaluator run ended. Deadline and interrupt both mean its process group was killed. */
export type Ending =
  | { readonly kind: "exit"; readonly exit: JobExit }
  | { readonly kind: "failed"; readonly error: Error }
  | { readonly kind: "deadline" }
  | { readonly kind: "interrupt" };

/**
 * Runs the evaluator until it exits or `interrupted` settles with the monotonic time of the
 * interrupt, which kills the job's group and waits for its leader. As in Go's context, whichever of
 * the deadline (a monotonic instant) and the interrupt came first decides, and either overrides how
 * the job itself ended.
 */
export const runEvaluator = (spec: JobSpec, deadlineAt: number, interrupted: Promise<number>) =>
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const ended = yield* Effect.raceFirst(
      jobs.run(spec).pipe(
        Effect.map((exit): Ending => ({ kind: "exit", exit })),
        Effect.catch((error) => Effect.succeed<Ending>({ kind: "failed", error })),
      ),
      Effect.promise(() => interrupted).pipe(
        Effect.map((at): Ending =>
          at >= deadlineAt ? { kind: "deadline" } : { kind: "interrupt" },
        ),
      ),
    );
    if (ended.kind === "deadline" || ended.kind === "interrupt") return ended;
    const killed = ended.kind === "exit" && ended.exit.killed;
    return killed || performance.now() >= deadlineAt ? ({ kind: "deadline" } as const) : ended;
  });

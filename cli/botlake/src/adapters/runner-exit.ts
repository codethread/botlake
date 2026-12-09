import * as Effect from "effect/Effect";

import { io } from "./io.ts";

/** Owns signaling this Bun child, never a PID supplied by a caller. */
export function runnerExit(child: Bun.Subprocess, workspace: string, generation: string) {
  const wait = Effect.promise(() => child.exited);
  let forced = false;
  const kill = io(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      forced = true;
    }
  });
  // SIGKILL cannot promise that the kernel will make a task waitable by a deadline.
  // Report a stuck reap, but never remove artifacts or publish an exit on that timer.
  const forceAndReap = kill.pipe(
    Effect.catch((error) => Effect.logError("lake SIGKILL failed; awaiting exit", error)),
    Effect.andThen(
      wait.pipe(
        Effect.timeoutOrElse({
          duration: 2_000,
          orElse: () =>
            Effect.logError("lake reap still pending; lease unverified").pipe(Effect.andThen(wait)),
        }),
      ),
    ),
    Effect.annotateLogs({ member: workspace, generation }),
  );
  return {
    wait,
    kill,
    forceAndReap,
    get forced() {
      return forced;
    },
  };
}

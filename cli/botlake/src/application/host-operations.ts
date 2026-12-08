import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { Json } from "effect/Schema";

import { hostRestartMembers } from "../domain/lake/registry.ts";
import type { MemberOperations } from "./members.ts";

/** Drain the whole snapshot before restoring any lake, under one lifecycle lock. */
export const restartHost = Effect.fn("hostOperations.restartHost")(function* (
  members: Pick<MemberOperations, "registry" | "locked" | "request">,
  requestId: string,
): Effect.fn.Return<Result.Result<Json, string>> {
  return yield* members.locked(
    Effect.gen(function* () {
      const registry = members.registry();
      if (registry.stopping) return Result.fail("supervisor is stopping");
      const lakes = hostRestartMembers(registry);

      const stopErrors: string[] = [];
      for (const { path } of lakes) {
        const stopped = yield* members.request(
          path,
          { type: "STOP", reason: "restart" },
          requestId,
        );
        if (stopped === undefined)
          stopErrors.push(`stop ${path}: lake did not accept the stop request`);
        else if (!stopped.outcome.ok) stopErrors.push(stopped.outcome.message);
      }
      if (stopErrors.length > 0) return Result.fail(stopErrors.join("\n"));
      // Shutdown closes admission to new starts before taking the lifecycle lock.
      if (members.registry().stopping) return Result.fail("supervisor is stopping");

      const startErrors: string[] = [];
      for (const { path, env } of lakes) {
        const started = yield* members.request(path, { type: "START", env }, requestId);
        if (started === undefined) {
          const reason = members.registry().stopping
            ? "supervisor is stopping"
            : "lake did not accept the start request";
          startErrors.push(`restart ${path}: ${reason}`);
        } else if (!started.outcome.ok)
          startErrors.push(`restart ${path}: ${started.outcome.message}`);
      }
      return startErrors.length > 0
        ? Result.fail(startErrors.join("\n"))
        : Result.succeed({ ready: true });
    }).pipe(Effect.uninterruptible),
  );
});

import { Effect, Fiber, Layer, Option, Result } from "effect";

import { encodeActivate, encodeDrain } from "../domain/wire/lake.ts";
import {
  exitReplyGraceMs,
  LakeHost,
  type Env,
  type HostedMember,
  type MemberExit,
} from "../ports/lake-host.ts";
import { Lease } from "../ports/lease.ts";
import { SupervisorEnv } from "../ports/supervisor-env.ts";
import { SupervisorIds } from "../ports/supervisor-runtime.ts";
import { IoError } from "./io.ts";
import { lakeReplies } from "./lake-replies.ts";
import { makeLakeRuns } from "./lake-run.ts";
import { probeLease } from "./lease.ts";

/** Exit grace is separate from the machine's deadline for receiving the stop reply. */
export function standaloneLakeHostLayer(
  home: string,
  exitGraceMs = 2_000,
  observeReplyBuffer?: (read: () => number) => void,
) {
  if (!Number.isSafeInteger(exitGraceMs) || exitGraceMs < 0)
    throw new Error("invalid lake exit grace");
  const host = Effect.gen(function* () {
    const lease = yield* Lease;
    const env = yield* SupervisorEnv;
    const nextId = yield* SupervisorIds;
    const createRun = yield* makeLakeRuns(home);
    // The member-scoped observer and exit finalizers outlive the start request.
    const start = Effect.fnUntraced(function* (workspace: string, launchEnv: Env) {
      const run = yield* createRun(workspace, nextId());
      const { child, process } = yield* run.spawn(lease, launchEnv, env.snapshot);
      const { generation, socket } = run;
      const { wait, forceAndReap, kill } = process;
      let draining = false;
      const channel = yield* Effect.gen(function* () {
        const fd = child.stdio[3];
        if (typeof fd !== "number")
          return yield* Effect.fail(new IoError("runner reply descriptor missing after spawn"));
        return yield* lakeReplies(fd);
      }).pipe(
        Effect.onError(() =>
          forceAndReap.pipe(Effect.andThen(run.finish(true).pipe(Effect.orDie))),
        ),
      );

      observeReplyBuffer?.(channel.buffered);

      // Observe exit eagerly, including when no lifecycle request is in progress. The
      // terminal clock races *observation*, not a cached PID or publication of a replacement.
      const startedAt = performance.now();
      const observe = Effect.gen(function* () {
        yield* Effect.raceFirst(
          wait,
          channel.terminal.pipe(
            Effect.andThen(Effect.sleep(exitGraceMs)),
            Effect.andThen(forceAndReap),
          ),
        );
        // A clean process exit is not a successful stop if a failed reply is still buffered.
        // Use the same window as the interpreter; keep the log if no verdict can be read in time.
        const terminal = yield* Effect.timeoutOption(channel.terminal, exitReplyGraceMs);
        const replyGraceExpired = Option.isNone(terminal);
        const { forced } = process;
        const phase = channel.phase;
        const unexpected =
          !draining ||
          forced ||
          child.exitCode !== 0 ||
          replyGraceExpired ||
          phase === "failed" ||
          phase === "reply-error";
        const ownership = yield* probeLease(lease, run.lock);
        const artifacts = yield* Effect.result(run.finish(unexpected));
        const exit: MemberExit = {
          code: child.exitCode,
          signal: child.signalCode === null ? null : String(child.signalCode),
          phase,
          forced,
          ...ownership,
          logPath: Result.isSuccess(artifacts) ? artifacts.success : null,
          ...(Result.isFailure(artifacts) ? { artifactError: artifacts.failure.message } : {}),
        };
        yield* (
          unexpected || exit.lease !== "available" || exit.artifactError !== undefined
            ? Effect.logError
            : Effect.logInfo
        )("lake member exited").pipe(
          Effect.annotateLogs({
            ...exit,
            ...(replyGraceExpired ? { replyGraceExpired } : {}),
            uptimeMs: performance.now() - startedAt,
          }),
        );
        return exit;
      }).pipe(
        Effect.tapCause((cause) => Effect.logError("lake exit cleanup failed", cause)),
        Effect.annotateLogs({ member: workspace, generation }),
      );
      // The member scope, not the starting request, owns the observer. Its sole
      // finalizer kills and joins even in a scope with parallel finalizers.
      const monitor = yield* Effect.acquireRelease(Effect.forkDetach(observe), (fiber) =>
        forceAndReap.pipe(Effect.andThen(Fiber.join(fiber)), Effect.orDie),
      );
      let inputEnded = false;
      const write = (line: Uint8Array, end: boolean) =>
        Effect.tryPromise({
          try: async () => {
            if (child.exitCode !== null || child.signalCode !== null || inputEnded)
              throw new Error("member control input closed");
            if (end) inputEnded = true;
            if ((await child.stdin.write(line)) !== line.byteLength)
              throw new Error("short write to member control input");
            if (end) await child.stdin.end();
            else await child.stdin.flush();
          },
          catch: (cause) => new IoError(cause),
        });
      return {
        generation,
        socket,
        pid: child.pid,
        awaitReaped: Effect.asVoid(wait),
        exited: Fiber.join(monitor),
        reaped: () =>
          child.exitCode === null && child.signalCode === null
            ? undefined
            : {
                code: child.exitCode,
                signal: child.signalCode === null ? null : String(child.signalCode),
              },
        nextReply: channel.next,
        kill,
        activate: write(encodeActivate(generation), false),
        drain: Effect.fn("lakeHost.drain")(
          (reason: Parameters<HostedMember["drain"]>[0], finishMs: number) => {
            draining = true;
            return write(encodeDrain(generation, reason, finishMs), true);
          },
        ),
      } satisfies HostedMember;
    }, Effect.uninterruptible);
    return { start };
  });
  return Layer.effect(LakeHost, host);
}

import { join } from "node:path";

import { Cause, Clock, Context, Effect, Exit, Fiber, FiberSet, Layer, Result, Scope } from "effect";

import { CapturedJobs, type CapturedJobsPort, type ObserveUncertainExit } from "../ports/jobs.ts";
import { Members, SupervisorFailure, publishSupervisorDefect } from "./members.ts";

const timeoutMs = 120_000;
const nanosPerMs = 1_000_000n;

export class Installer extends Context.Service<
  Installer,
  {
    readonly install: (
      path: string,
      env: Readonly<Record<string, string>>,
      requestedAt: bigint,
    ) => Effect.Effect<Result.Result<string, string>>;
    readonly refusal: (path: string) => string | undefined;
    readonly shutdown: Effect.Effect<void>;
  }
>()("botlake/Installer") {}

/** Keep the job owned through interruption, independent of any later member startup. */
const makeInstaller = Effect.gen(function* () {
  const jobs = yield* CapturedJobs;
  const members = yield* Members;
  const fatal = yield* SupervisorFailure;
  const stopping = () => members.registry().stopping;
  const scope = yield* Scope.fork(yield* Effect.scope);
  const active = yield* Scope.provide(scope)(FiberSet.make<Result.Result<string, string>>());
  const fenced = new Map<string, string>();
  const install = Effect.fn("installer.install")(function* (
    path: string,
    env: Readonly<Record<string, string>>,
    requestedAt: bigint,
  ) {
    const log = Effect.runSyncWith(yield* Effect.context());
    const job = installLake(jobs, path, env, requestedAt, stopping, (error) => {
      const reason = `workspace ${path} is fenced until supervisor restart: bun install leader exit was not confirmed: ${error.message}`;
      fenced.set(path, reason);
      log(
        Effect.logError("install leader exit unconfirmed; workspace starts fenced").pipe(
          Effect.annotateLogs({ member: path, error: error.message }),
        ),
      );
    }).pipe(
      Effect.onExit((exit) =>
        publishSupervisorDefect(fatal, exit).pipe(
          Effect.andThen(
            Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
              ? Effect.logWarning("install job failed", exit.cause)
              : Effect.void,
          ),
        ),
      ),
    );
    const exit = yield* Effect.acquireUseRelease(
      FiberSet.run(active, job, { startImmediately: false }),
      Fiber.await,
      (fiber, waited) => (Exit.hasInterrupts(waited) ? Fiber.interrupt(fiber) : Effect.void),
    );
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause))
        return Result.fail("supervisor is stopping");
      return yield* Effect.failCause(exit.cause);
    }
    return exit.value;
  });
  return {
    install,
    refusal: (path: string) => fenced.get(path),
    shutdown: Scope.close(scope, Exit.void),
  };
});

export const installerLayer = Layer.effect(Installer, makeInstaller);

const installLake = Effect.fn("installer.installLake")(function* (
  jobs: CapturedJobsPort,
  path: string,
  env: Readonly<Record<string, string>>,
  requestedAt: bigint,
  stopping: () => boolean,
  observeUncertainExit: ObserveUncertainExit,
) {
  const cwd = join(path, ".botlake");
  const elapsed = (yield* Clock.monotonicTimeNanos) - requestedAt;
  const budget = timeoutMs - Number(elapsed / nanosPerMs);
  const failed = (message: string, output = "") => {
    // Go's TrimSpace includes NEL and excludes BOM, unlike String#trim.
    const trimmed = output.match(/\P{White_Space}(?:.*\P{White_Space})?/su)?.[0] ?? "";
    return Result.fail(`bun install in ${cwd} failed: ${message}\n${trimmed}`);
  };
  if (stopping()) return Result.fail("supervisor is stopping");
  if (budget <= 0) return failed("context deadline exceeded");
  const ran = yield* Effect.result(
    jobs.run(
      {
        argv: ["bun", "install", "--no-progress"],
        cwd,
        env,
        stdin: new Uint8Array(),
        timeoutMs: budget,
      },
      observeUncertainExit,
    ),
  );
  if (Result.isFailure(ran)) return failed(ran.failure.message);
  const { exit, output } = ran.success;
  if (Result.isFailure(exit)) return failed(exit.failure.message, output);
  const { code, signal, killed } = exit.success;
  if (code === 0 && !killed) return Result.succeed(output);
  const reason = signal === undefined ? `exit status ${code}` : `signal: ${signal}`;
  return failed(killed ? `${reason}\ncontext deadline exceeded` : reason, output);
});

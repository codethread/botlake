/* oxlint-disable import/max-dependencies -- the composition root wires every adapter. */
import { randomBytes } from "node:crypto";
import { fstatSync, mkdirSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { nativeCustody } from "../adapters/custody.ts";
import { canonical } from "../adapters/go-path.ts";
import { installJobs } from "../adapters/install-jobs.ts";
import { IoError, io } from "../adapters/io.ts";
import { nativeLease } from "../adapters/lease.ts";
import { listenUnix } from "../adapters/listener.ts";
import { addonPath } from "../adapters/native.ts";
import { nodeHttpTransport } from "../adapters/node-http-transport.ts";
import { standaloneLakeHost } from "../adapters/standalone-lake-host.ts";
import { stderrLogging } from "../adapters/stderr-logging.ts";
import { supervisorEnv } from "../adapters/supervisor-env.ts";
import { makeSupervisor, type Supervisor } from "../application/supervisor.ts";
import { workspaceCustodies } from "../application/workspace-custodies.ts";
import type { LeasePort } from "../ports/lease.ts";
import type { Listen, Listener, ListenerStats } from "../ports/listener.ts";
import { botlakeHome } from "./client.ts";
import { printFailure } from "./output.ts";
import { cliBuildId, cliVersion } from "./version.ts";

export async function start(
  warnAudience: (write: (line: string) => void) => void,
): Promise<number> {
  const logging = stderrLogging();
  try {
    warnAudience(logging.enqueue);
    // Bun's opt-in orphan watchdog can steal a custody wait status. Refuse even before locking.
    if (process.env["BUN_FEATURE_FLAG_NO_ORPHANS"] !== undefined)
      throw new Error(
        "BUN_FEATURE_FLAG_NO_ORPHANS is defined: process custody must be the only reaper of its children; remove it from the environment and start again",
      );
    return await runSupervisor(
      (home, listenerStats) =>
        Effect.gen(function* () {
          const env = supervisorEnv(process.env);
          const custody = workspaceCustodies(nativeCustody(home), env.snapshot);
          const supervisor = yield* makeSupervisor({
            env,
            logging: logging.inspect,
            jobs: installJobs(() => env.snapshot()["PATH"]),
            listener: listenerStats,
            host: standaloneLakeHost({ home, childEnv: env.snapshot }),
            transport: nodeHttpTransport,
            custody,
            canonical: (path) => canonical(path, process.cwd()),
            facts: {
              addonPath: addonPath(),
              pid: process.pid,
              runtimeVersion: Bun.version,
              botlakeVersion: cliVersion,
              supervisorBuildId: cliBuildId,
            },
            randomId: () => randomBytes(16).toString("hex"),
            memory: () => {
              const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
              return { rss, heapTotal, heapUsed, external, arrayBuffers };
            },
          });
          return { supervisor, logLive: custody.logLive };
        }),
      nativeLease,
      listenUnix,
      logging,
    );
  } catch (error) {
    // Pre-ready failures use the CLI format, but share the supervisor's ordered, bounded sink.
    const chunks: string[] = [];
    printFailure(error, (chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    });
    logging.terminal(chunks.join(""));
    await flushAtExit(logging.flush, exitBudgetMs, () => process.exit(1));
    return 1;
  }
}

// Leave a short tail of the fatal budget for the final (possibly timeout) diagnostic.
const exitBudgetMs = 2000;
const finalWriteMs = 100;
const exitImmediately = Effect.sync(() => process.exit(1));

type Flush = () => Promise<void>;

/** The kernel may never finish a blocking pipe write, even after all JS producers have stopped. */
async function flushAtExit(flush: Flush, budgetMs: number, onTimeout: () => never) {
  const deadline = setTimeout(onTimeout, budgetMs);
  try {
    await flush();
  } finally {
    clearTimeout(deadline);
  }
}

/** Hard exit leaves native custody trees alone and closes runners' control input via the OS. */
const abandon = (
  cause: Cause.Cause<unknown>,
  logLive: Effect.Effect<void>,
  logging: ReturnType<typeof stderrLogging>,
  deadline: number,
) =>
  Effect.gen(function* () {
    yield* Effect.logFatal("supervisor failed; exiting without draining lakes", cause);
    yield* logLive.pipe(
      Effect.timeout(Math.max(0, deadline - performance.now() - finalWriteMs)),
      Effect.catchCause((error) => Effect.logError("could not report live custody", error)),
    );
    yield* Effect.promise(logging.flush);
  }).pipe(
    Effect.onError(() => exitImmediately),
    Effect.andThen(exitImmediately),
  );

class SupervisorAlreadyRunning extends Error {
  readonly _tag = "SupervisorAlreadyRunning";
}

type MakeSupervisor = (
  home: string,
  listenerStats: () => ListenerStats,
) => Effect.Effect<
  { readonly supervisor: Supervisor; readonly logLive: Effect.Effect<void> },
  Error,
  Scope.Scope
>;

/** Before ready, unwind a failed bind; after ready, only an orderly stop closes the resource scope. */
export function runSupervisor(
  make: MakeSupervisor,
  lease: LeasePort = nativeLease,
  listen: Listen = listenUnix,
  logging = stderrLogging(),
): Promise<number> {
  let phase: "binding" | "serving" | "abandoning" = "binding";
  let watchingLock = true;
  let interruptOrderly: (() => void) | undefined;
  const seizeExit = () => {
    phase = "abandoning";
    interruptOrderly?.();
  };
  const fail = (
    cause: Cause.Cause<unknown>,
    supervisor: Supervisor,
    logLive: Effect.Effect<void>,
  ) =>
    Effect.suspend(() => {
      if (phase === "abandoning") return Effect.never;
      const deadline = performance.now() + exitBudgetMs;
      seizeExit();
      // A ledger's interruption/finalizer must not extend the absolute reporting budget.
      setTimeout(() => process.exit(1), exitBudgetMs);
      return Effect.sync(() => {
        supervisor.refuseStarts();
      }).pipe(
        Effect.catchCause((error) => Effect.logError("could not refuse lake starts", error)),
        Effect.andThen(abandon(cause, logLive, logging, deadline)),
        logging.exitLogs,
        Effect.onError(() => exitImmediately),
      );
    });
  // An in-flight socket close may finish while fatal reporting is underway. Do not proceed to
  // unlink or explicitly release the lease after the fatal policy has taken ownership.
  const unlessAbandoning = (cleanup: () => void) =>
    Effect.suspend(() => {
      if (phase === "abandoning") return Effect.never;
      cleanup();
      return Effect.void;
    });
  const prepare = (signalScope: Scope.Scope) =>
    Effect.gen(function* () {
      const home = yield* io(botlakeHome);
      yield* io(() => mkdirSync(home, { recursive: true, mode: 0o700 }));
      const lockPath = join(home, "botlake.lock");
      const lock = yield* lease.tryAcquire(lockPath);
      if (lock === null)
        return yield* Effect.fail(new SupervisorAlreadyRunning("Botlake is already running"));
      // LIFO: disarm the watchdog just before the lease's own release, after socket cleanup.
      yield* Effect.addFinalizer(() =>
        unlessAbandoning(() => {
          watchingLock = false;
        }),
      );
      const checkLock = yield* io(() => instanceLockCheck(lockPath, lock));
      const socket = join(home, "botlake.sock");
      // Only the lock holder may remove a socket left by a supervisor that died.
      yield* io(() => {
        checkLock();
        rmSync(socket, { force: true });
      });
      let listener: Listener;
      const { supervisor, logLive } = yield* make(home, () => listener.inspect());
      const listenerFailed = Deferred.makeUnsafe<Cause.Cause<unknown>>();
      listener = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            listen(
              socket,
              (line, reply) =>
                phase === "serving" ? supervisor.handle(line, reply) : Promise.resolve(),
              (error) => {
                Deferred.doneUnsafe(listenerFailed, Effect.succeed(Cause.die(error)));
              },
            ),
          catch: (cause) => new IoError(cause),
        }),
        (bound) =>
          Effect.suspend(() => {
            if (phase === "abandoning") return Effect.never;
            return Effect.promise(async () => {
              checkLock();
              await bound.close();
            });
          }).pipe(
            Effect.andThen(
              unlessAbandoning(() => {
                checkLock();
                rmSync(socket, { force: true });
              }),
            ),
            // A lost lock makes it unsafe to close/unlink even before ready. Do not return
            // with a bound listener holding the process open.
            Effect.catchCause((cause) => fail(cause, supervisor, logLive)),
          ),
      );

      // Keep the signal handler installed even while orderly socket and lease cleanup runs.
      const signalled = yield* Scope.provide(signalScope)(
        terminationSignals(supervisor, logging, seizeExit),
      );
      return { home, supervisor, logLive, listenerFailed, signalled, checkLock };
    });

  const program = Effect.gen(function* () {
    const signalScope = yield* Effect.scope;
    const resources = yield* Scope.make();
    const { home, supervisor, logLive, listenerFailed, signalled, checkLock } = yield* prepare(
      signalScope,
    ).pipe(
      Scope.provide(resources),
      Effect.onError((cause) => Scope.close(resources, Exit.failCause(cause))),
    );

    return yield* Effect.gen(function* () {
      const finished = Deferred.makeUnsafe<void, unknown>();
      const lockLost = Effect.forever(
        Effect.sleep("250 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (watchingLock) checkLock();
            }),
          ),
        ),
      );
      const fatal = Effect.raceAllFirst([
        Deferred.await(listenerFailed),
        supervisor.fatal,
        lockLost,
      ]).pipe(Effect.flatMap((cause) => Effect.failCause(cause)));
      const orderly = Effect.gen(function* () {
        const ready = yield* Effect.sync(() => {
          // A listener can report failure before listen() returns. Check and publish in the same
          // synchronous turn, rather than relying on the watcher to have forwarded the cause.
          if (
            phase !== "binding" ||
            Deferred.isDoneUnsafe(listenerFailed) ||
            Deferred.isDoneUnsafe(finished)
          )
            return false;
          checkLock();
          writeSync(1, '{"ready":true}\n');
          phase = "serving";
          return true;
        });
        if (!ready) return yield* Effect.never;
        yield* Effect.logInfo("supervisor ready").pipe(
          Effect.annotateLogs({ pid: process.pid, home, version: cliVersion }),
        );
        const signal = yield* Effect.raceFirst(
          Deferred.await(signalled),
          supervisor.stopRequested.pipe(Effect.as(null)),
        );
        yield* Effect.logInfo("supervisor shutdown requested").pipe(
          Effect.annotateLogs(signal === null ? { by: "stop" } : { signal }),
          logging.exitLogs,
        );
        yield* supervisor.shutdown.pipe(logging.exitLogs);
        yield* Scope.close(resources, Exit.void);
      });

      // Watch through socket teardown. A fatal notification must not join the orderly fiber
      // before reporting and exiting: it could be blocked in a resource finalizer.
      yield* Deferred.into(fatal, finished).pipe(Effect.forkChild({ startImmediately: true }));
      const draining = yield* Deferred.into(orderly, finished).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      interruptOrderly = () => {
        draining.interruptUnsafe();
      };
      yield* Deferred.await(finished).pipe(
        Effect.catchCause((cause) => fail(cause, supervisor, logLive)),
      );
      return 0;
    }).pipe(Effect.catchCause((cause) => fail(cause, supervisor, logLive)));
  });
  return Effect.runPromise(
    program.pipe(
      Effect.tap((code) =>
        Effect.promise(() =>
          flushAtExit(logging.flush, exitBudgetMs, () =>
            process.exit(phase === "abandoning" ? 1 : code),
          ),
        ),
      ),
      Effect.scoped,
      Effect.provide(logging.layer),
    ),
  );
}

/** A flock belongs to the open inode, not its name. An unlinked/replaced path no longer fences a
 * second supervisor. Also detect a closed or reused descriptor. */
function instanceLockCheck(path: string, fd: number): () => void {
  const held = fstatSync(fd, { bigint: true });
  const owns = (file: typeof held) => file.dev === held.dev && file.ino === held.ino;
  return () => {
    try {
      if (owns(fstatSync(fd, { bigint: true })) && owns(statSync(path, { bigint: true }))) return;
    } catch (cause) {
      throw new Error(`lost the instance lock: ${path}`, { cause });
    }
    throw new Error(`lost the instance lock: ${path}`);
  };
}

const terminationSignals = Effect.fnUntraced(function* (
  supervisor: Supervisor,
  logging: ReturnType<typeof stderrLogging>,
  seizeExit: () => void,
) {
  const signalled = Deferred.makeUnsafe<NodeJS.Signals>();
  const runSync = Effect.runSyncWith(yield* Effect.context());
  const onSignal = (signal: NodeJS.Signals) => {
    if (Deferred.doneUnsafe(signalled, Effect.succeed(signal))) return;
    seizeExit();
    try {
      runSync(
        Effect.logError("second termination signal; exiting without orderly shutdown").pipe(
          Effect.annotateLogs({ signal, members: supervisor.describe() }),
          logging.exitLogs,
        ),
      );
    } finally {
      void flushAtExit(logging.flush, finalWriteMs, () => process.exit(1)).finally(() =>
        process.exit(1),
      );
    }
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      }),
  );
  return signalled;
});

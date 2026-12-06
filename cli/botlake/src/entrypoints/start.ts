/* oxlint-disable import/max-dependencies -- the composition root wires every adapter. */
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
import { asError, io } from "../adapters/io.ts";
import { nativeLease } from "../adapters/lease.ts";
import { listenUnix } from "../adapters/listener.ts";
import { addonPath } from "../adapters/native.ts";
import { nodeHttpTransport } from "../adapters/node-http-transport.ts";
import { standaloneLakeHost } from "../adapters/standalone-lake-host.ts";
import { stderrLogging } from "../adapters/stderr-logging.ts";
import { makeSupervisor, type Supervisor } from "../application/supervisor.ts";
import { workspaceCustodies } from "../application/workspace-custodies.ts";
import type { LeasePort } from "../ports/lease.ts";
import type { Listen, Listener, ListenerStats } from "../ports/listener.ts";
import { supervisorEnv } from "../ports/supervisor-env.ts";
import { botlakeHome } from "./client.ts";
import { cliBuildId, cliVersion } from "./version.ts";

export function start(): Promise<number> {
  // Wait ownership is a precondition of in-process custody, not something to detect afterwards:
  // Bun's opt-in orphan watchdog waits for any child and could take a custody wait status.
  // Refuse whatever the value: which spellings Bun reads as off is its business, and a wrong
  // guess here would be silent.
  if (process.env["BUN_FEATURE_FLAG_NO_ORPHANS"] !== undefined)
    return Promise.reject(
      new Error(
        "BUN_FEATURE_FLAG_NO_ORPHANS is defined: process custody must be the only reaper of its children; remove it from the environment and start again",
      ),
    );
  return runSupervisor((home, listenerStats) =>
    Effect.gen(function* () {
      const env = supervisorEnv(process.env);
      const custody = workspaceCustodies(home, nativeCustody(), env.snapshot);
      const supervisor = yield* makeSupervisor({
        env,
        jobs: installJobs(() => env.snapshot()["PATH"]),
        listener: listenerStats,
        host: standaloneLakeHost({ home, childEnv: env.snapshot }),
        transport: nodeHttpTransport,
        custody,
        canonical: (path) => canonical(path, process.cwd()),
        facts: {
          addonPath: addonPath(),
          pid: process.pid,
          botlakeVersion: cliVersion,
          supervisorBuildId: cliBuildId,
        },
      });
      return { supervisor, logLive: custody.logLive };
    }),
  );
}

const exitImmediately = Effect.sync(() => process.exit(1));

/** Hard exit leaves native custody trees alone and closes runners' control input via the OS. */
const abandon = (cause: Cause.Cause<unknown>, logLive: Effect.Effect<void>) =>
  Effect.logFatal("supervisor failed; exiting without draining lakes", cause).pipe(
    Effect.andThen(
      logLive.pipe(
        Effect.timeout("2 seconds"),
        Effect.catchCause((error) => Effect.logError("could not report live custody", error)),
      ),
    ),
    Effect.onError(() => exitImmediately),
    Effect.andThen(exitImmediately),
  );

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
): Promise<number> {
  let phase: "binding" | "serving" | "abandoning" = "binding";
  let watchingLock = true;
  const fail = (
    cause: Cause.Cause<unknown>,
    supervisor: Supervisor,
    logLive: Effect.Effect<void>,
    interruptDrain: Effect.Effect<void> = Effect.void,
  ) =>
    Effect.suspend(() => {
      if (phase === "abandoning") return Effect.never;
      phase = "abandoning";
      return Effect.sync(() => {
        supervisor.refuseStarts();
      }).pipe(
        Effect.catchCause((error) => Effect.logError("could not refuse lake starts", error)),
        Effect.andThen(interruptDrain),
        Effect.andThen(abandon(cause, logLive)),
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
      if (lock === null) return yield* Effect.fail(new Error("Botlake is already running"));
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
          catch: asError,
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
      const signalled = yield* Scope.provide(signalScope)(terminationSignals(supervisor));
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
          if (Deferred.isDoneUnsafe(listenerFailed) || Deferred.isDoneUnsafe(finished))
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
        );
        yield* supervisor.shutdown;
        yield* Scope.close(resources, Exit.void);
      });

      // Watch through socket teardown. A fatal notification must not join the orderly fiber
      // before reporting and exiting: it could be blocked in a resource finalizer.
      yield* Deferred.into(fatal, finished).pipe(Effect.forkChild({ startImmediately: true }));
      const draining = yield* Deferred.into(orderly, finished).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(finished).pipe(
        Effect.catchCause((cause) =>
          fail(
            cause,
            supervisor,
            logLive,
            Effect.sync(() => {
              draining.interruptUnsafe();
            }),
          ),
        ),
      );
      return 0;
    }).pipe(Effect.catchCause((cause) => fail(cause, supervisor, logLive)));
  });
  return Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(stderrLogging)));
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

const terminationSignals = Effect.fnUntraced(function* (supervisor: Supervisor) {
  const signalled = Deferred.makeUnsafe<NodeJS.Signals>();
  const runSync = Effect.runSyncWith(yield* Effect.context());
  const onSignal = (signal: NodeJS.Signals) => {
    if (Deferred.doneUnsafe(signalled, Effect.succeed(signal))) return;
    try {
      runSync(
        Effect.logError("second termination signal; exiting without orderly shutdown").pipe(
          Effect.annotateLogs({ signal, members: supervisor.describe() }),
        ),
      );
    } finally {
      process.exit(1);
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

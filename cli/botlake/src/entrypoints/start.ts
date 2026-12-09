/* oxlint-disable import/max-dependencies -- the composition root wires every adapter. */
import { fstat, rmSync, writeSync } from "node:fs";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import { nativeCustodyLayer } from "../adapters/custody.ts";
import { filesystemLayer, platformFilesLayer } from "../adapters/filesystem.ts";
import { installJobsLayer } from "../adapters/install-jobs.ts";
import { IoError, io } from "../adapters/io.ts";
import { nativeJobsLayer } from "../adapters/jobs.ts";
import { nativeLeaseLayer } from "../adapters/lease.ts";
import { unixListenerLayer } from "../adapters/listener.ts";
import { nodeHttpTransportLayer } from "../adapters/node-http-transport.ts";
import { standaloneLakeHostLayer } from "../adapters/standalone-lake-host.ts";
import { stderrLogging } from "../adapters/stderr-logging.ts";
import { supervisorEnvLayer } from "../adapters/supervisor-env.ts";
import {
  inspectNativeLayer,
  supervisorFactsLayer,
  supervisorIdsLayer,
  supervisorMemoryLayer,
} from "../adapters/supervisor-runtime.ts";
import { Supervisor, supervisorLayer } from "../application/supervisor.ts";
import { workspaceCustodiesLayer } from "../application/workspace-custodies.ts";
import { Lease } from "../ports/lease.ts";
import { Listener, ListenerInspection, type BoundListener } from "../ports/listener.ts";
import { TraceExport } from "../ports/tracing.ts";
import {
  audienceConfig,
  errorFormatConfig,
  homeConfig,
  noOrphansConfig,
  readConfig,
  traceEndpointConfig,
} from "./config.ts";
import { audienceWarning, printFailure } from "./output.ts";
import { cliBuildId, cliVersion } from "./version.ts";

export async function start(): Promise<number> {
  const logging = stderrLogging();
  try {
    if (readConfig(audienceConfig)) logging.enqueue(audienceWarning);
    // Bun's opt-in orphan watchdog can steal a custody wait status. Refuse even before locking.
    if (readConfig(noOrphansConfig))
      throw new Error(
        "BUN_FEATURE_FLAG_NO_ORPHANS is defined: process custody must be the only reaper of its children; remove it from the environment and start again",
      );
    const home = readConfig(homeConfig);
    readConfig(errorFormatConfig);
    const adapters = Layer.mergeAll(
      nativeCustodyLayer(home),
      nativeJobsLayer,
      nativeLeaseLayer,
      nodeHttpTransportLayer,
      supervisorEnvLayer(process.env),
      supervisorFactsLayer(cliVersion, cliBuildId),
      supervisorIdsLayer,
      supervisorMemoryLayer,
      inspectNativeLayer,
      filesystemLayer,
      logging.inspectionLayer,
    );
    const application = supervisorLayer.pipe(
      Layer.provide(
        Layer.mergeAll(workspaceCustodiesLayer, installJobsLayer, standaloneLakeHostLayer(home)),
      ),
      Layer.provide(adapters),
    );
    const endpoint = readConfig(traceEndpointConfig);
    const tracing =
      endpoint === null
        ? undefined
        : (await import("../adapters/trace-export.ts")).traceExportLayer(endpoint, cliVersion);
    return await Effect.runPromise(
      runSupervisor(home, application, logging, tracing).pipe(
        Effect.provide(Layer.merge(nativeLeaseLayer, unixListenerLayer)),
      ),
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
const traceFlushMs = 200;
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
const abandon = Effect.fn("start.abandon")(
  function* (
    cause: Cause.Cause<unknown>,
    logLive: Effect.Effect<void>,
    logging: ReturnType<typeof stderrLogging>,
    deadline: number,
  ) {
    yield* Effect.logFatal("supervisor failed; exiting without draining lakes", cause);
    yield* logLive.pipe(
      Effect.timeout(Math.max(0, deadline - performance.now() - finalWriteMs)),
      Effect.catchCause((error) => Effect.logError("could not report live custody", error)),
    );
    yield* Effect.promise(logging.flush);
  },
  Effect.onError(() => exitImmediately),
  Effect.andThen(exitImmediately),
);

class SupervisorAlreadyRunning extends Error {
  readonly _tag = "SupervisorAlreadyRunning";
}

/** Before ready, unwind a failed bind; after ready, only an orderly stop closes the resource scope. */
export function runSupervisor(
  home: string,
  application: Layer.Layer<Supervisor, never, typeof ListenerInspection.Identifier>,
  logging = stderrLogging(),
  tracing?: Layer.Layer<never>,
) {
  let phase: "binding" | "serving" | "abandoning" = "binding";
  let watchingLock = true;
  let interruptOrderly: (() => void) | undefined;
  const seizeExit = () => {
    phase = "abandoning";
    interruptOrderly?.();
  };
  const fail = (cause: Cause.Cause<unknown>, supervisor: Supervisor["Service"]) =>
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
        Effect.andThen(abandon(cause, supervisor.logLive, logging, deadline)),
        logging.exitLogs,
        Effect.onError(() => exitImmediately),
      );
    });
  // Do not start socket close or explicitly release the lease after the fatal policy takes over.
  const unlessAbandoning = <A, E>(action: Effect.Effect<A, E>) =>
    Effect.suspend(() => (phase === "abandoning" ? Effect.never : action));
  // The application captures this context for every request and member fiber.
  // As with the serve loop, do not install a parent span during scope wiring.
  const prepare = Effect.fnUntraced(function* (signalScope: Scope.Scope, resources: Scope.Scope) {
    const lease = yield* Lease;
    const listen = yield* Listener;
    const files = yield* FileSystem.FileSystem;
    const { join } = yield* Path.Path;
    yield* files.makeDirectory(home, { recursive: true, mode: 0o700 });
    const lockPath = join(home, "botlake.lock");
    const lock = yield* lease.tryAcquire(lockPath);
    if (lock === null)
      return yield* Effect.fail(new SupervisorAlreadyRunning("Botlake is already running"));
    // LIFO: disarm the watchdog just before the lease's own release, after socket cleanup.
    yield* Effect.addFinalizer(() =>
      unlessAbandoning(
        Effect.sync(() => {
          watchingLock = false;
        }),
      ),
    );
    const { check: checkLock } = yield* instanceLockCheck(lockPath, lock);
    const socket = join(home, "botlake.sock");
    // Remove a stale socket in the same turn as the successful lock check, before serving.
    yield* checkLock.pipe(
      Effect.andThen(
        io(() => {
          rmSync(socket, { force: true });
        }),
      ),
    );
    let listener: BoundListener;
    const context = yield* Layer.buildWithScope(
      application.pipe(Layer.provide(Layer.succeed(ListenerInspection, () => listener.inspect()))),
      resources,
    );
    const supervisor = Context.get(context, Supervisor);
    const listenerFailed = Deferred.makeUnsafe<Cause.Cause<unknown>>();
    listener = yield* Effect.acquireRelease(
      listen(
        socket,
        (line, reply) => (phase === "serving" ? supervisor.handle(line, reply) : Effect.void),
        (cause) => {
          Deferred.doneUnsafe(listenerFailed, Effect.succeed(cause));
        },
      ),
      (bound) =>
        checkLock.pipe(
          unlessAbandoning,
          Effect.andThen(unlessAbandoning(bound.close)),
          // Detect lock loss during teardown even if a watchdog tick has not observed it yet.
          Effect.andThen(unlessAbandoning(checkLock)),
          // A lost lock makes it unsafe to close/unlink even before ready. Do not return
          // with a bound listener holding the process open.
          Effect.catchCause((cause) => fail(cause, supervisor)),
        ),
    );

    // Keep the signal handler installed even while orderly socket and lease cleanup runs.
    const signalled = yield* Scope.provide(signalScope)(
      terminationSignals(supervisor, logging, seizeExit),
    );
    return { supervisor, listenerFailed, signalled, checkLock };
  });

  const serve = Effect.fnUntraced(function* (traceScope: Scope.Closeable) {
    const signalScope = yield* Effect.scope;
    const resources = yield* Scope.make();
    const { supervisor, listenerFailed, signalled, checkLock } = yield* prepare(
      signalScope,
      resources,
    ).pipe(
      Scope.provide(resources),
      Effect.onError((cause) => Scope.close(resources, Exit.failCause(cause))),
    );

    return yield* Effect.gen(function* () {
      const finished = Deferred.makeUnsafe<void, unknown>();
      const lockLost = Effect.forever(
        Effect.sleep("250 millis").pipe(
          Effect.andThen(Effect.suspend(() => (watchingLock ? checkLock : Effect.void))),
          // Release may have disarmed the watchdog while its I/O was in flight.
          Effect.catch((error) => (watchingLock ? Effect.die(error) : Effect.void)),
        ),
      );
      const fatal = Effect.raceAllFirst([
        Deferred.await(listenerFailed),
        supervisor.fatal,
        lockLost,
      ]).pipe(Effect.flatMap((cause) => Effect.failCause(cause)));
      const orderly = Effect.gen(function* () {
        yield* checkLock;
        const ready = yield* Effect.sync(() => {
          // A listener can report failure before listen() returns. Check and publish in the same
          // synchronous turn, rather than relying on the watcher to have forwarded the cause.
          if (
            phase !== "binding" ||
            Deferred.isDoneUnsafe(listenerFailed) ||
            Deferred.isDoneUnsafe(finished)
          )
            return false;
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
        // One hard deadline covers exporter flush, exporter scope close and the stderr tail.
        // Keep the signal handlers and fatal watcher alive throughout this phase.
        const deadline = performance.now() + exitBudgetMs;
        const watchdog = setTimeout(
          () => process.exit(phase === "abandoning" ? 1 : 0),
          Math.max(0, deadline - performance.now()),
        );
        yield* Effect.gen(function* () {
          const { flush } = yield* TraceExport;
          yield* flush.pipe(
            Effect.timeoutOption(
              Math.max(0, Math.min(traceFlushMs, deadline - performance.now() - finalWriteMs)),
            ),
            logging.exitLogs,
          );
          yield* Scope.close(traceScope, Exit.void);
          yield* Effect.promise(logging.flush);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              clearTimeout(watchdog);
            }),
          ),
        );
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
      yield* Deferred.await(finished).pipe(Effect.catchCause((cause) => fail(cause, supervisor)));
      return 0;
    }).pipe(Effect.catchCause((cause) => fail(cause, supervisor)));
  });
  return Effect.gen(function* () {
    const traceScope = yield* Scope.make();
    return yield* Effect.gen(function* () {
      if (tracing === undefined) return yield* serve(traceScope);
      const context = yield* Layer.buildWithScope(tracing, traceScope);
      return yield* serve(traceScope).pipe(Effect.provideContext(context));
    }).pipe(Effect.onError((cause) => Scope.close(traceScope, Exit.failCause(cause))));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(logging.layer, platformFilesLayer)));
}

const readFdStat = promisify(fstat);

/** A flock belongs to the open inode, not its name. Detect replacement or descriptor reuse. */
const instanceLockCheck = Effect.fn("start.instanceLockCheck")(function* (
  path: string,
  fd: number,
) {
  const lost = (cause?: unknown) =>
    new IoError(new Error(`lost the instance lock: ${path}`, { cause }));
  const descriptor = Effect.tryPromise({
    try: () => readFdStat(fd, { bigint: true }),
    catch: lost,
  });
  const held = yield* descriptor;
  const owns = (file: { readonly dev: bigint; readonly ino: bigint }) =>
    file.dev === held.dev && file.ino === held.ino;
  const check = Effect.gen(function* () {
    if (
      !(
        owns(yield* descriptor) &&
        owns(
          yield* Effect.tryPromise({
            try: () => stat(path, { bigint: true }),
            catch: lost,
          }),
        )
      )
    )
      return yield* Effect.fail(lost());
  });
  return { check };
});

const terminationSignals = Effect.fnUntraced(function* (
  supervisor: Supervisor["Service"],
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

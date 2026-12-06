/* oxlint-disable import/max-dependencies -- the composition root wires every adapter. */
import { mkdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { canonical } from "../adapters/go-path.ts";
import { asError, io } from "../adapters/io.ts";
import { nativeLease } from "../adapters/lease.ts";
import { listenUnix } from "../adapters/listener.ts";
import { nodeHttpTransport } from "../adapters/node-http-transport.ts";
import { standaloneLakeHost } from "../adapters/standalone-lake-host.ts";
import { stderrLogging } from "../adapters/stderr-logging.ts";
import { unavailableCustody } from "../adapters/unavailable-custody.ts";
import { makeSupervisor } from "../application/supervisor.ts";
import { botlakeHome } from "./client.ts";
import { cliBuildId, cliVersion } from "./version.ts";

type Ending =
  | { readonly kind: "stop" }
  | { readonly kind: "signal"; readonly signal: string }
  | { readonly kind: "fatal"; readonly cause: Cause.Cause<unknown> };

/**
 * The supervisor can no longer vouch for its state. Exit at once, without draining lakes or
 * stopping custody; runners see their control input close when this process ends.
 */
const abandon = (cause: Cause.Cause<unknown>) =>
  Effect.logFatal("supervisor failed; exiting without draining lakes", cause).pipe(
    Effect.andThen(Effect.sync(() => process.exit(1))),
  );

/**
 * Runs the foreground supervisor; the only entrypoint that loads the supervisor graph. A failure
 * before the ready line is thrown for the caller to print, as Go's `Serve` returns it. Afterwards
 * the exit code says whether the supervisor stopped in order.
 *
 * Teardown order: the orderly shutdown drains lakes and stops custody, then the scope ends
 * accepted sockets, unlinks the socket and releases the instance lock last.
 */
export async function start(): Promise<number> {
  let ready = false;
  const program = Effect.gen(function* () {
    const home = yield* io(botlakeHome);
    yield* io(() => mkdirSync(home, { recursive: true, mode: 0o700 }));
    const lock = yield* nativeLease.tryAcquire(join(home, "botlake.lock"));
    if (lock === null) return yield* Effect.fail(new Error("Botlake is already running"));
    const socket = join(home, "botlake.sock");
    // Only the lock holder may remove a socket left by a supervisor that died.
    yield* io(() => {
      rmSync(socket, { force: true });
    });
    const supervisor = yield* makeSupervisor({
      host: standaloneLakeHost({ home }),
      transport: nodeHttpTransport,
      custody: unavailableCustody,
      canonical: (path) => canonical(path, process.cwd()),
      facts: { pid: process.pid, botlakeVersion: cliVersion, supervisorBuildId: cliBuildId },
    });

    const ended = Deferred.makeUnsafe<Ending>();
    const end = (ending: Ending) => Deferred.doneUnsafe(ended, Effect.succeed(ending));
    const listenerFailed = Deferred.makeUnsafe<Cause.Cause<unknown>>();
    // Observed for the supervisor's whole life, shutdown included.
    const fatal = Effect.raceFirst(Deferred.await(listenerFailed), supervisor.fatal).pipe(
      Effect.map((cause): Ending => ({ kind: "fatal", cause })),
    );
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          listenUnix(socket, supervisor.handle, (error) => {
            Deferred.doneUnsafe(listenerFailed, Effect.succeed(Cause.die(error)));
          }),
        catch: asError,
      }),
      (listener) =>
        Effect.promise(() => listener.close()).pipe(
          Effect.andThen(
            Effect.sync(() => {
              rmSync(socket, { force: true });
            }),
          ),
        ),
    );

    const runSync = Effect.runSyncWith(yield* Effect.context());
    let signals = 0;
    const onSignal = (signal: NodeJS.Signals) => {
      signals += 1;
      if (signals === 1) {
        end({ kind: "signal", signal });
        return;
      }
      runSync(
        Effect.logError("second termination signal; exiting without orderly shutdown").pipe(
          Effect.annotateLogs({ signal, members: supervisor.describe() }),
        ),
      );
      process.exit(1);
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

    yield* io(() => writeSync(1, '{"ready":true}\n'));
    ready = true;
    yield* Effect.logInfo("supervisor ready").pipe(
      Effect.annotateLogs({ pid: process.pid, home, version: cliVersion }),
    );

    const ending = yield* Effect.raceAll([
      Deferred.await(ended),
      supervisor.stopRequested.pipe(Effect.as<Ending>({ kind: "stop" })),
      fatal,
    ]);
    if (ending.kind === "fatal") return yield* abandon(ending.cause);
    yield* Effect.logInfo("supervisor shutdown requested").pipe(
      Effect.annotateLogs(ending.kind === "signal" ? { signal: ending.signal } : { by: "stop" }),
    );
    const done = yield* Effect.raceFirst(
      supervisor.shutdown.pipe(Effect.as<Ending>({ kind: "stop" })),
      fatal,
    );
    if (done.kind === "fatal") return yield* abandon(done.cause);
    return 0;
  });
  const exit = await Effect.runPromiseExit(
    program.pipe(Effect.scoped, Effect.provide(stderrLogging)),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  if (!ready) throw Cause.squash(exit.cause);
  return Effect.runPromise(abandon(exit.cause).pipe(Effect.provide(stderrLogging)));
}

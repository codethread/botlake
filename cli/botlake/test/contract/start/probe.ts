import {
  appendFileSync,
  closeSync,
  openSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

import { Cause, Deferred, Effect, Layer } from "effect";

import { listenUnix } from "../../../src/adapters/listener.ts";
import { stderrLogging } from "../../../src/adapters/stderr-logging.ts";
import { Supervisor } from "../../../src/application/supervisor.ts";
import { runSupervisor } from "../../../src/entrypoints/start.ts";
import { Lease } from "../../../src/ports/lease.ts";
import { Listener } from "../../../src/ports/listener.ts";
import { TraceExport } from "../../../src/ports/tracing.ts";

const home = process.env["BL_HOME"];
if (home === undefined) throw new Error("probe requires a disposable BL_HOME");
const trace = join(home, "trace");
const record = (event: string) => {
  appendFileSync(trace, `${event}\n`);
};
const mode = process.argv[2];
if (mode === "check-umask") process.umask(0o022);
const livePid = Number(process.argv[3]);
const fatal = Deferred.makeUnsafe<Cause.Cause<unknown>>();
const stop = Deferred.makeUnsafe<void>();
const decoder = new TextDecoder();
let startsRefused = false;
const releaseShutdown = Deferred.makeUnsafe<void>();
const heldSecondSignal = mode === "release-during-flush";

const supervisor = Layer.succeed(Supervisor, {
  handle: (line) =>
    Effect.sync(() => {
      switch (decoder.decode(line)) {
        case "fatal":
          Deferred.doneUnsafe(fatal, Effect.succeed(Cause.die(new Error("registry defect"))));
          break;
        case "listener-fatal":
          throw new Error("listener handler failed");
        case "stop":
          Deferred.doneUnsafe(stop, Effect.void);
          break;
        case "admission-probe":
          record("request admitted");
          break;
        default:
          throw new Error("unknown probe action");
      }
    }),
  stopRequested: Deferred.await(stop),
  fatal: Deferred.await(fatal),
  refuseStarts() {
    startsRefused = true;
    record("refuse starts");
  },
  shutdown: Effect.suspend(() => {
    record("shutdown");
    if (mode === "defect") throw new Error("defect in shutdown");
    if (heldSecondSignal) return Deferred.await(releaseShutdown);
    if (mode === "hang") return Effect.uninterruptible(Effect.never);
    return Effect.void;
  }),
  describe: () => {
    if (heldSecondSignal) Deferred.doneUnsafe(releaseShutdown, Effect.void);
    return [{ state: "draining" }];
  },
  logLive: Effect.sync(() => {
    if (!startsRefused) throw new Error("lake starts must be refused before reporting");
  }).pipe(
    Effect.andThen(
      Effect.logError("live custody handle").pipe(
        Effect.annotateLogs({
          handle: "h1",
          owner: "owner",
          key: "key",
          pid: livePid,
          pgid: livePid,
          stdoutPath: join(home, "out"),
          stderrPath: join(home, "err"),
        }),
      ),
    ),
    Effect.andThen(
      Effect.suspend(() => {
        if (mode === "wedged-report") {
          record("wedged report");
          return Effect.uninterruptible(Effect.never);
        }
        if (mode === "report-defect") throw new Error("report failed");
        if (mode === "report-hold") {
          record("reporting");
          return Effect.never;
        }
        return Effect.void;
      }),
    ),
  ),
});

const lease = Layer.succeed(Lease, {
  tryAcquire: (path) =>
    Effect.acquireRelease(
      Effect.sync(() => openSync(path, "wx")),
      (fd) =>
        Effect.gen(function* () {
          record("lock close");
          closeSync(fd);
          if (mode === "lease-close-hold") yield* Effect.sleep("400 millis");
        }),
    ),
});

const listenerLayer = Layer.succeed(Listener, (path, handle, onFailure) =>
  Effect.gen(function* () {
    const listener = yield* listenUnix(path, handle, onFailure);
    if (mode === "check-umask") {
      if ((statSync(path).mode & 0o777) !== 0o600)
        throw new Error("socket was not private at bind");
      const restored = process.umask(0o022);
      if (restored !== 0o022) throw new Error("umask was not restored at bind");
      record("private socket, restored umask");
    }
    if (mode === "bind-failure") onFailure(Cause.die(new Error("listener failed during bind")));
    if (mode === "pre-ready-lock-loss") {
      const lock = join(home, "botlake.lock");
      renameSync(lock, `${lock}.old`);
      writeFileSync(lock, "replacement");
    }
    return {
      inspect: () => listener.inspect(),
      close: Effect.gen(function* () {
        record("listener close");
        if (mode === "hold-close") yield* Effect.sleep("15 seconds");
        yield* listener.close;
      }),
    };
  }),
);

const traceFlush = mode === "trace-flush";
const logging =
  heldSecondSignal || mode === "wedged-report" || traceFlush
    ? stderrLogging(async (line) => {
        if (line.includes("second termination signal")) await Bun.sleep(25);
        writeSync(2, line);
        if (mode === "wedged-report" || traceFlush) await new Promise<void>(() => {});
      })
    : undefined;

const tracing = traceFlush
  ? Layer.effect(
      TraceExport,
      Effect.gen(function* () {
        const defaults = yield* TraceExport;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            record("trace scope close");
          }),
        );
        return {
          ...defaults,
          flush: Effect.sync(() => {
            record("trace flush");
          }).pipe(Effect.andThen(Effect.never)),
        };
      }),
    )
  : undefined;

process.exitCode = await Effect.runPromise(
  runSupervisor(home, supervisor, logging, tracing).pipe(
    Effect.provide(Layer.merge(lease, listenerLayer)),
  ),
);

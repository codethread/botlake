import { appendFileSync, closeSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { io } from "../../../src/adapters/io.ts";
import { listenUnix } from "../../../src/adapters/listener.ts";
import { stderrLogging } from "../../../src/adapters/stderr-logging.ts";
import { runSupervisor } from "../../../src/entrypoints/start.ts";

const home = process.env["BL_HOME"];
if (home === undefined) throw new Error("probe requires a disposable BL_HOME");
const trace = join(home, "trace");
const record = (event: string) => {
  appendFileSync(trace, `${event}\n`);
};
const mode = process.argv[2];
const livePid = Number(process.argv[3]);
const fatal = Deferred.makeUnsafe<Cause.Cause<unknown>>();
const stop = Deferred.makeUnsafe<void>();
const decoder = new TextDecoder();
let startsRefused = false;
const releaseShutdown = Deferred.makeUnsafe<void>();
const heldSecondSignal = mode === "release-during-flush";

process.exitCode = await runSupervisor(
  () =>
    Effect.succeed({
      supervisor: {
        async handle(line) {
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
        },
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
    }),
  {
    tryAcquire: (path) =>
      Effect.acquireRelease(
        io(() => openSync(path, "wx")),
        (fd) =>
          Effect.gen(function* () {
            record("lock close");
            closeSync(fd);
            if (mode === "lease-close-hold") yield* Effect.sleep("400 millis");
          }),
      ),
  },
  async (path, handle, onFailure) => {
    const listener = await listenUnix(path, handle, onFailure);
    if (mode === "bind-failure") onFailure(new Error("listener failed during bind"));
    if (mode === "pre-ready-lock-loss") {
      const lock = join(home, "botlake.lock");
      renameSync(lock, `${lock}.old`);
      writeFileSync(lock, "replacement");
    }
    return {
      inspect: () => listener.inspect(),
      async close() {
        record("listener close");
        if (mode === "hold-close") await Bun.sleep(15000);
        await listener.close();
      },
    };
  },
  heldSecondSignal || mode === "wedged-report"
    ? stderrLogging(async (line) => {
        if (line.includes("second termination signal")) await Bun.sleep(25);
        writeSync(2, line);
        if (mode === "wedged-report") await new Promise<void>(() => {});
      })
    : undefined,
);

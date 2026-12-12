import { Effect, Layer } from "effect";

import { supervisorEnvLayer } from "../../src/adapters/supervisor-env.ts";
import { supervisorMemoryLayer } from "../../src/adapters/supervisor-runtime.ts";
import { CapturedJobs } from "../../src/ports/jobs.ts";
import { InspectNative, SupervisorFacts } from "../../src/ports/supervisor-runtime.ts";
import { WorkspaceCustodies } from "../../src/ports/workspace-custodies.ts";

/** The real host and listener do not require a native custody ledger in the filesystem contract. */
export const fixtureSupervisorFacts = Layer.mergeAll(
  supervisorEnvLayer(process.env),
  supervisorMemoryLayer,
  Layer.succeed(InspectNative, () => {
    throw new Error("unexpected native inspection");
  }),
  Layer.succeed(SupervisorFacts, {
    addonPath: "test",
    pid: process.pid,
    runtimeVersion: Bun.version,
    botlakeVersion: "test",
    home: "/supervisor-home",
    supervisorBuildId: "test",
  }),
  Layer.succeed(CapturedJobs, { run: () => Effect.die(new Error("unexpected install")) }),
  Layer.succeed(WorkspaceCustodies, {
    open: () => Effect.void,
    request: () => Effect.die(new Error("unexpected custody request")),
    snapshot: Effect.succeed({ activeProcesses: {}, custodyFaults: {} }),
    logLive: Effect.logError("live custody handle").pipe(
      Effect.annotateLogs({ handle: "orphan-witness" }),
    ),
    shutdown: Effect.void,
  }),
);

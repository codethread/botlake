import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Custody, type ActiveProcess, type CustodyHandle } from "../ports/custody.ts";
import { SupervisorEnv } from "../ports/supervisor-env.ts";
import { WorkspaceCustodies, type WorkspaceCustodiesPort } from "../ports/workspace-custodies.ts";

class CustodyUnavailable extends Error {
  readonly _tag = "CustodyUnavailable";
}

/** The supervisor owns each workspace's custody, not the individual lake generations. */
const makeWorkspaceCustodies = Effect.gen(function* () {
  const port = yield* Custody;
  const environment = yield* SupervisorEnv;
  const custodies = new Map<string, CustodyHandle>();
  let sealed = false;
  const isSealed = () => sealed;
  const refusing = () => Effect.fail(new CustodyUnavailable("supervisor is exiting"));
  const parallel = { concurrency: "unbounded", discard: true } as const;

  // A failed native inspection is a diagnostic about that workspace, never evidence that
  // it has no running processes. Keep whichever facts could be read, including its siblings'.
  const snapshot = Effect.gen(function* () {
    const activeProcesses: Record<string, readonly ActiveProcess[]> = {};
    const custodyFaults: Record<string, string> = {};
    yield* Effect.forEach(
      custodies,
      ([member, custody]) =>
        Effect.gen(function* () {
          const active = yield* Effect.result(custody.activeProcesses);
          const fault = yield* Effect.result(custody.fault);
          const errors: string[] = [];
          if (Result.isFailure(active))
            errors.push(`reading active processes: ${active.failure.message}`);
          else if (active.success.length > 0) activeProcesses[member] = active.success;
          if (Result.isFailure(fault))
            errors.push(`reading custody fault: ${fault.failure.message}`);
          else if (fault.success !== null) errors.push(fault.success);
          if (errors.length > 0) custodyFaults[member] = errors.join("; ");
        }),
      parallel,
    );
    return { activeProcesses, custodyFaults };
  });

  return {
    // Starts and recoveries hold the lifecycle lock until their spawn settles.
    open: Effect.fn("workspaceCustodies.open")(function* (workspace: string) {
      if (isSealed()) return yield* refusing();
      if (custodies.has(workspace)) return;
      const custody = yield* port.open(workspace);
      if (isSealed()) return yield* refusing();
      custodies.set(workspace, custody);
    }),
    request: Effect.fn("workspaceCustodies.request")(function* (
      workspace: string,
      operation: string,
      payload: Uint8Array | undefined,
    ) {
      if (sealed && operation === "process.launch") return yield* refusing();
      const custody = custodies.get(workspace);
      if (custody === undefined)
        return yield* Effect.fail(new CustodyUnavailable("workspace has no process custody"));
      const env = operation === "process.launch" ? environment.snapshot() : {};
      return yield* custody.request(operation, payload ?? new Uint8Array(), env);
    }),
    snapshot,
    logLive: Effect.suspend(() => {
      // Freeze admission before yielding. Native sealing orders each census against launches
      // already in its executor (including those whose caller has gone away).
      sealed = true;
      return Effect.forEach(
        custodies,
        ([member, custody]) =>
          custody.sealAndListLive.pipe(
            Effect.flatMap((handles) =>
              Effect.forEach(
                handles,
                (handle) =>
                  Effect.logFatal("leaving custody process running").pipe(
                    Effect.annotateLogs({ ...handle }),
                  ),
                { discard: true },
              ),
            ),
            Effect.catch((error) =>
              Effect.logError("could not report live custody handles", error.message),
            ),
            Effect.onInterrupt(() => Effect.logError("fatal custody report incomplete")),
            Effect.annotateLogs({ member }),
          ),
        parallel,
      );
    }),
    shutdown: Effect.suspend(() =>
      Effect.forEach(
        custodies,
        ([member, custody]) =>
          custody.shutdown.pipe(
            // Go reports a failed tree cleanup but still shuts the remaining custodies and sockets.
            Effect.catch((error) =>
              Effect.logError("custody shutdown failed", error.message).pipe(
                Effect.annotateLogs({ member }),
              ),
            ),
          ),
        parallel,
      ),
    ),
  } satisfies WorkspaceCustodiesPort;
});

export const workspaceCustodiesLayer = Layer.effect(WorkspaceCustodies, makeWorkspaceCustodies);

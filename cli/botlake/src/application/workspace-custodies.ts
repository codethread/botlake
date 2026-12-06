import { createHash } from "node:crypto";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { ActiveProcess, CustodyHandle, CustodyPort } from "../ports/custody.ts";
import type { WorkspaceCustodies } from "../ports/workspace-custodies.ts";

/** The supervisor owns these ledgers, not the individual lake generations. */
export function workspaceCustodies(
  home: string,
  custody: CustodyPort,
  environment: () => Readonly<Record<string, string>>,
): WorkspaceCustodies {
  const ledgers = new Map<string, CustodyHandle>();
  let sealed = false;
  const refusing = () => Effect.fail(new Error("supervisor is exiting"));
  const parallel = { concurrency: "unbounded", discard: true } as const;

  // A failed native inspection is a diagnostic about that workspace, never evidence that
  // it has no running processes. Keep whichever facts could be read, including its siblings'.
  const snapshot = Effect.gen(function* () {
    const activeProcesses: Record<string, readonly ActiveProcess[]> = {};
    const custodyFaults: Record<string, string> = {};
    yield* Effect.forEach(
      ledgers,
      ([member, ledger]) =>
        Effect.gen(function* () {
          const active = yield* Effect.result(ledger.activeProcesses);
          const fault = yield* Effect.result(ledger.fault);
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
    open: (workspace) =>
      Effect.gen(function* () {
        if (sealed) return yield* refusing();
        if (ledgers.has(workspace)) return;
        const root = join(home, "processes", createHash("sha256").update(workspace).digest("hex"));
        const ledger = yield* custody.open(root);
        if (sealed) return yield* refusing();
        ledgers.set(workspace, ledger);
      }),
    request: (workspace, operation, payload) =>
      Effect.gen(function* () {
        if (sealed && operation === "process.launch") return yield* refusing();
        const ledger = ledgers.get(workspace);
        if (ledger === undefined)
          return yield* Effect.fail(new Error("workspace has no process custody"));
        const env = operation === "process.launch" ? environment() : {};
        return yield* ledger.request(operation, payload ?? new Uint8Array(), env);
      }),
    snapshot,
    logLive: Effect.suspend(() => {
      // Freeze admission before yielding. Native sealing orders each census against launches
      // already in its executor (including those whose caller has gone away).
      sealed = true;
      return Effect.forEach(
        ledgers,
        ([member, ledger]) =>
          ledger.sealAndListLive.pipe(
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
        ledgers,
        ([member, ledger]) =>
          ledger.shutdown.pipe(
            // Go reports a failed tree cleanup but still shuts the remaining ledgers and sockets.
            Effect.catch((error) =>
              Effect.logError("custody shutdown failed", error.message).pipe(
                Effect.annotateLogs({ member }),
              ),
            ),
          ),
        parallel,
      ),
    ),
  };
}

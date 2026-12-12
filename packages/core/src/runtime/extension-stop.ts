import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { Fault } from "../core/json.ts";
import { attemptFault } from "./effect-bridge.ts";
import { invocationSignal } from "./invocation-interop.ts";
import { invocationDrained } from "./invocations.ts";

export type ExtensionStop = ReturnType<typeof makeExtensionStop>;

/**
 * One extension's stop, and the only place it is held. Host, work admission, the store fence,
 * the peer guard and the Promise face all read this owner. Admission follows the lake, so it
 * closes first; activation then calls `stop` once, after onStopping and after invocations are
 * revoked, and before any drain. Whatever must react, such as interrupting background fibers,
 * listens to the signal.
 */
/** Whether the lake takes new work: not while extensions register, nor once it starts stopping. */
export type Admission = "registering" | "open" | "closed";

// One reason for everything a lake drain cancels: an op that ends because its callback honoured
// the stop then fails with its own revocation reason, so it is not mistaken for a late error.
const reason = invocationDrained;

export function makeExtensionStop(admission: () => Admission) {
  const { signal, revoke } = invocationSignal(() => reason);
  const stopped = Deferred.makeUnsafe<never, Fault>();
  signal.addEventListener(
    "abort",
    () => {
      Deferred.doneUnsafe(stopped, Effect.fail(reason));
    },
    { once: true },
  );
  return {
    reason,
    signal,
    /** Throws the reason once stopped. Call it once, before a synchronous body. */
    check(this: void): void {
      signal.throwIfAborted();
    },
    /**
     * Admission for new work. Closed with the reason as soon as the lake starts stopping,
     * before onStopping runs, so nothing new starts while admitted work is told to stop.
     */
    admit: attemptFault(() => {
      const state = admission();
      if (state === "closed") throw reason;
      if (state === "registering")
        throw new Fault("lifecycle", "Use onStart to launch extension work during startup");
    }),
    /** Fails with the reason when the extension stops, for work that races its stop. */
    stopped: Deferred.await(stopped),
    stop: revoke,
  };
}

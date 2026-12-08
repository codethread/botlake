import * as Effect from "effect/Effect";

/** Handle a failed reply write without converting a programming defect into a disconnect. */
export const reportCallerGone = Effect.logInfo("caller disconnected before the reply was written");

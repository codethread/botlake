import * as Effect from "effect/Effect";

import type { WorkspaceCustodies } from "../ports/workspace-custodies.ts";

/**
 * Stands in until custody is connected: workspaces open, and every `process.*` request fails
 * loudly instead of pretending there are no processes.
 */
export const unavailableCustody: WorkspaceCustodies = {
  open: () => Effect.void,
  request: () =>
    Effect.fail(new Error("process custody is not available in the Bun supervisor yet")),
  snapshot: Effect.succeed({ activeProcesses: {}, custodyFaults: {} }),
  logLive: Effect.void,
  shutdown: Effect.void,
};

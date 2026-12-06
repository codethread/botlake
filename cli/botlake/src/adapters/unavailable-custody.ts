import * as Effect from "effect/Effect";

import type { CustodyPort } from "../ports/custody.ts";

/**
 * Stands in until custody is connected: workspaces open, and every `process.*` request fails
 * loudly instead of pretending there are no processes.
 */
export const unavailableCustody: CustodyPort = {
  open: () => Effect.void,
  request: () =>
    Effect.fail(new Error("process custody is not available in the Bun supervisor yet")),
  activeProcesses: Effect.succeed({}),
  shutdown: Effect.void,
};

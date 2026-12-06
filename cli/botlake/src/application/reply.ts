import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import type { Reply } from "../ports/listener.ts";

/** A reply write failed: the caller is gone, and the rest of the reply is abandoned. */
export class CallerGone extends Data.TaggedError("CallerGone")<{ readonly cause: unknown }> {}

export type Writer = (
  bytes: Uint8Array,
  backpressure?: (blocked: boolean) => void,
) => Effect.Effect<void, CallerGone>;

/** Writes one frame at a time, honouring the connection's backpressure. */
export function writer(reply: Reply): Writer {
  return (bytes, backpressure) =>
    Effect.tryPromise({
      try: () => reply.write(bytes, backpressure),
      catch: (cause) => new CallerGone({ cause }),
    });
}

/** Completes once `signal` aborts. */
export function aborted(signal: AbortSignal): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const listener = () => {
      resume(Effect.void);
    };
    signal.addEventListener("abort", listener, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", listener);
    });
  });
}

import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { Reply } from "../ports/listener.ts";

/** A reply write failed: the caller is gone, and the rest of the reply is abandoned. */
export class CallerGone extends Data.TaggedError("CallerGone")<{ readonly cause: unknown }> {}

export type Writer = (
  bytes: Uint8Array,
  backpressure?: (blocked: boolean) => void,
) => Effect.Effect<void, CallerGone>;

/** Writes one frame at a time, honouring the connection's backpressure. */
export function writer(reply: Reply): Writer {
  return Effect.fnUntraced(function* (
    bytes: Uint8Array,
    backpressure?: (blocked: boolean) => void,
  ) {
    yield* Effect.tryPromise({
      try: () => reply.write(bytes, backpressure),
      catch: (cause) => new CallerGone({ cause }),
    });
  });
}

/** Completes once `signal` aborts. */
export const aborted = Effect.fnUntraced(function* (signal: AbortSignal) {
  yield* Effect.callback<void>((resume) => {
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
});

export const reportRequestFailure = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
  if (Cause.hasInterruptsOnly(cause)) return;
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure) && failure.value instanceof CallerGone)
    return yield* Effect.logInfo("caller disconnected before the reply was written");
  yield* Effect.logError("request failed", cause);
});

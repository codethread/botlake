import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { isFault } from "../core/json.ts";

/** Preserve thrown values and Faults at Core's existing Promise entry points. */
export function runLakeEffect<A, E>(work: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromiseExit(work, { signal }).then((exit) => {
    if (Exit.isFailure(exit)) throw failureValue(exit.cause);
    return exit.value;
  });
}

/** The Promise facade preserves the external caller's abort reason, not Effect's interrupt marker. */
export async function runSignalledLakeEffect<A, E>(
  work: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(work, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
  throw failureValue(exit.cause);
}

/** Classify a refusal only after the synchronous operation has unwound. */
export function attemptFault<A>(work: () => A) {
  return Effect.try(work).pipe(
    Effect.catchTag("UnknownError", ({ cause }) =>
      isFault(cause) ? Effect.fail(cause) : Effect.die(cause),
    ),
  );
}

/** Legacy observers may return a foreign promise with no cancellation protocol. */
export function legacyObserver(
  run: () => unknown,
  report: (error: unknown) => void,
): Effect.Effect<void> {
  return Effect.suspend(() => {
    const value = run();
    if (Effect.isEffect(value))
      return Effect.die(new TypeError("Legacy observer returned an Effect"));
    return Predicate.isPromiseLike(value)
      ? Effect.asVoid(Effect.tryPromise((_signal) => value))
      : Effect.void;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        report(failureValue(cause));
      }),
    ),
  );
}

export function failureValue<E>(cause: Cause.Cause<E>): unknown {
  if (cause.reasons.length <= 1) return unwrapForeignError(Cause.squash(cause));
  return new AggregateError(failureValues(cause), "Multiple lake failures");
}

export function failureValues<E>(cause: Cause.Cause<E>): unknown[] {
  return cause.reasons.map((reason) =>
    unwrapForeignError(Cause.squash(Cause.fromReasons([reason]))),
  );
}

export async function bindLegacyInstance<T>(
  activate: () => T | Promise<T>,
  bind: (value: T) => void,
): Promise<void> {
  bind(await activate());
}

/** Hold the native Stream scope across pulls, including while the legacy consumer is idle. */
export function streamAsIterable<A, E>(
  stream: Stream.Stream<A, E>,
  signal: AbortSignal,
): AsyncIterable<A> {
  const source = Stream.toAsyncIterable(stream);
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]();
      const detach = () => {
        signal.removeEventListener("abort", abort);
      };
      async function close(): Promise<IteratorResult<A>> {
        detach();
        return (await iterator.return?.()) ?? { done: true, value: undefined };
      }
      function abort(): void {
        void close().catch((cause: unknown) =>
          runLakeEffect(Effect.logError("Error closing an aborted lake stream", cause)),
        );
      }
      return {
        async next() {
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          try {
            const item = await iterator.next();
            signal.throwIfAborted();
            if (item.done === true) detach();
            return item;
          } catch (error) {
            detach();
            signal.throwIfAborted();
            throw error;
          }
        },
        return: close,
      };
    },
  };
}

// -- Private helpers --

function unwrapForeignError(error: unknown): unknown {
  return Cause.isUnknownError(error) ? error.cause : error;
}

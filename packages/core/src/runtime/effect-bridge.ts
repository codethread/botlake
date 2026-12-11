import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/** Preserve thrown values and Faults at Core's existing Promise entry points. */
export function runLakeEffect<A, E>(work: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromiseExit(work, { signal }).then((exit) => {
    if (Exit.isFailure(exit)) throw failureValue(exit.cause);
    return exit.value;
  });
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

// -- Private helpers --

function unwrapForeignError(error: unknown): unknown {
  return Cause.isUnknownError(error) ? error.cause : error;
}

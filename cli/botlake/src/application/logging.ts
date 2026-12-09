import * as Effect from "effect/Effect";

/** Correlation fields every lifecycle, relay and custody log carries when they apply. */
export interface LogContext {
  readonly member?: string;
  readonly generation?: string;
  readonly request_id?: string;
  readonly invocation_id?: string;
}

/** Annotates every log written inside `effect` with the given correlation fields. */
export const withLogContext =
  (context: LogContext) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.annotateLogs(effect, { ...context });

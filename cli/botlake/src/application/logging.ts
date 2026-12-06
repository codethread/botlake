import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

export type LogStats = {
  readonly bufferedBytes: number;
  readonly droppedLines: number;
  readonly lastWriteError: string | null;
};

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

/** One JSON object per line: time, level, message, then correlation fields and the cause. */
export const jsonLines = (write: (line: string) => void): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    const { timestamp, level, message, annotations, cause } = Logger.formatStructured.log(options);
    write(`${JSON.stringify({ time: timestamp, level, message, ...annotations, cause })}\n`);
  });

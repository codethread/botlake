import * as Effect from "effect/Effect";

export function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause), { cause });
}

/** Import a throwing runtime API at the adapter boundary without losing its diagnostic. */
export const io = <A>(read: () => A) => Effect.try({ try: read, catch: asError });

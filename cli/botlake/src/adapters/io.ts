import * as Effect from "effect/Effect";

export class IoError extends Error {
  readonly _tag = "IoError";

  constructor(cause: unknown) {
    const error = asError(cause);
    super(error.message, { cause: error });
  }

  /** A structured log message must retain the original OS error fields. */
  toJSON(): unknown {
    return this.cause;
  }
}

export function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause), { cause });
}

/** Import a throwing runtime API at the adapter boundary without losing its diagnostic. */
export const io = Effect.fn("io.read")(<A>(read: () => A) =>
  Effect.try({ try: read, catch: (cause) => new IoError(cause) }),
);

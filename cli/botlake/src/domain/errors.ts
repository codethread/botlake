import * as Data from "effect/Data";

/** A request reached a command the Bun build does not provide yet. */
export class NotImplemented extends Data.TaggedError("NotImplemented")<{
  readonly message: string;
}> {}

/** Expected supervisor failures. Each becomes one wire error frame. */
export type SupervisorError = NotImplemented;

export interface WireError {
  readonly type: "error";
  readonly code: "botlake";
  readonly message: string;
}

/** The `error` member of a failed supervisor frame, as Go's errFrame writes it. */
export function toWireError(error: SupervisorError): WireError {
  return { type: "error", code: "botlake", message: error.message };
}

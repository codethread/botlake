/**
 * The relay translator: a pure reducer from one invocation's lake frames, its member's drain and
 * its upstream end to the frames the caller receives. It preserves the delivery contract: at most one
 * terminal frame, an opener before any stream terminal, `uncertain` for a drain that interrupts an
 * admitted call, and no fabricated terminal when the lake disappears without a drain.
 */
import * as Result from "effect/Result";

import {
  type DrainReason,
  errorFrame,
  failureFrame,
  frame,
  lifecycleError,
  resultFrame,
  streamEnd,
  streamFailure,
  streamItem,
  streamOpener,
} from "../wire/client.ts";
import { decodeInvokeFrame } from "../wire/lake.ts";
import { decodeString, isString, scan } from "../wire/raw-json.ts";

export interface RelayState {
  readonly requestId: string;
  /** The supervisor-generated ID every lake frame must carry. */
  readonly invocationId: string;
  /** The member's canonical path, reported in lifecycle errors. */
  readonly workspace: string;
  /** `done` once the caller's last frame has been written, or the relay was abandoned. */
  readonly phase: "awaiting" | "streaming" | "done";
  readonly drain: DrainReason | undefined;
}

export type RelayInput =
  /** One lake frame line, without its newline. */
  | { readonly type: "frame"; readonly line: Uint8Array }
  /** The member started draining. */
  | { readonly type: "drain"; readonly reason: DrainReason }
  /** The response body ended: undefined at end-of-file, otherwise the read error. */
  | { readonly type: "end"; readonly error: string | undefined }
  /** The request failed before response headers arrived. */
  | { readonly type: "unavailable"; readonly message: string }
  /** The lake answered with a status other than 200: `lake rejected invocation: …`. */
  | { readonly type: "rejected"; readonly message: string };

export type RelayStep = {
  readonly state: RelayState;
  /** Why the relay ended without a terminal frame; the caller then sees end-of-file. */
  readonly anomaly: string | undefined;
} &
  /** The opener first, then any immediate terminal when admission drained before the reply. */
  (
    | { readonly opened: true; readonly frames: readonly [Uint8Array, ...Uint8Array[]] }
    | { readonly opened?: never; readonly frames: readonly Uint8Array[] }
  );

export function openRelay(
  fields: Pick<RelayState, "requestId" | "invocationId" | "workspace">,
): RelayState {
  return { ...fields, phase: "awaiting", drain: undefined };
}

/** The reply to a request a draining member refused before any lake POST. */
export function notAdmitted(workspace: string, reason: DrainReason): Uint8Array {
  return frame({ ok: false, error: lifecycleError(workspace, reason, "not-admitted") });
}

export function relay(state: RelayState, input: RelayInput): RelayStep {
  if (state.phase === "done") return emit(state);
  switch (input.type) {
    case "drain": {
      const draining = { ...state, drain: input.reason };
      return state.phase === "streaming" ? interrupted(draining) : emit(draining);
    }
    case "end":
      return lost(state, input.error ?? "response ended without a terminal frame");
    case "unavailable":
      return finish(
        state,
        state.drain === undefined
          ? errorFrame(`${uncertainPrefix}${input.message}`)
          : frame({ ok: false, error: lifecycleError(state.workspace, state.drain, "uncertain") }),
      );
    case "rejected":
      return finish(state, errorFrame(`${uncertainPrefix}${input.message}`));
    case "frame":
      return translate(state, input.line);
  }
}

// -- Private helpers --

const uncertainPrefix = "response ended; request delivery uncertain and was not replayed: ";

function translate(state: RelayState, line: Uint8Array): RelayStep {
  const decoded = decodeInvokeFrame(line);
  if (Result.isFailure(decoded)) return lost(state, decoded.failure.message);
  const lake = decoded.success;
  if (lake.invocationId !== state.invocationId)
    return abandon(state, "lake returned a mismatched invocation ID");
  const streaming = state.phase === "streaming";
  switch (lake.kind) {
    case "result":
      if (streaming) return abandon(state, "lake returned a result inside a stream");
      return finish(state, resultFrame(lake.value, lake.contentType));
    case "stream": {
      if (streaming) return abandon(state, "lake returned a duplicate stream opener");
      const opened = { ...state, phase: "streaming" as const };
      const opener = streamOpener(state.requestId);
      if (state.drain === undefined)
        return { state: opened, frames: [opener], anomaly: undefined, opened: true };
      const stopped = interrupted(opened);
      return { ...stopped, frames: [opener, ...stopped.frames], opened: true };
    }
    case "item":
      if (!streaming || lake.value === undefined)
        return abandon(state, "lake returned an item outside a stream");
      return emit(state, streamItem(lake.value));
    case "end":
      if (!streaming) return abandon(state, "lake ended a stream before opening it");
      return finish(state, streamEnd(state.requestId));
    case "error": {
      if (lake.error === undefined) return abandon(state, "lake returned an empty error");
      if (errorCode(lake.error) === "drained") {
        if (state.drain === undefined)
          return abandon(state, "lake reported drain without a lifecycle transition");
        return interrupted(state);
      }
      return finish(
        state,
        streaming ? streamFailure(state.requestId, lake.error) : failureFrame(lake.error),
      );
    }
    default:
      return abandon(state, `lake returned unknown invocation frame ${JSON.stringify(lake.kind)}`);
  }
}

/** The upstream failed. A drain explains it; otherwise the caller gets end-of-file. */
function lost(state: RelayState, reason: string): RelayStep {
  return state.drain === undefined ? abandon(state, reason) : interrupted(state);
}

/** The drain interrupted an admitted call: one `uncertain` terminal, after any opener. */
function interrupted(state: RelayState): RelayStep {
  const error = lifecycleError(state.workspace, state.drain ?? "stop", "uncertain");
  return finish(
    state,
    state.phase === "streaming" ? streamFailure(state.requestId, error) : failureFrame(error),
  );
}

function emit(state: RelayState, ...frames: Uint8Array[]): RelayStep {
  return { state, frames, anomaly: undefined };
}

function finish(state: RelayState, ...frames: Uint8Array[]): RelayStep {
  return { state: { ...state, phase: "done" }, frames, anomaly: undefined };
}

function abandon(state: RelayState, anomaly: string): RelayStep {
  return { state: { ...state, phase: "done" }, frames: [], anomaly };
}

/** Inspect only the exact `code` member; never normalize the forwarded error. */
function errorCode(error: Uint8Array): string | undefined {
  const scanned = scan(error);
  if (Result.isFailure(scanned)) return undefined;
  const code = scanned.success.members?.find((member) => member.name === "code");
  return code !== undefined && isString(error, code.value)
    ? decodeString(error, code.value)
    : undefined;
}

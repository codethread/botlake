/**
 * Rebuilds frames the Go supervisor wrote with Bun's encoders, from the frame's own parts.
 * Forwarded values come from Go's frame, since Go compacts them and Bun forwards them as received;
 * everything the supervisor writes itself is encoded from values.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  errorFrame,
  failureFrame,
  frame,
  lifecycleError,
  resultFrame,
  streamEnd,
  streamFailure,
  streamItem,
  streamOpener,
} from "../../src/domain/wire/client.ts";
import type { GoJson } from "../../src/domain/wire/encode.ts";
import { scan, slice } from "../../src/domain/wire/json.ts";
import { bytes, text } from "./support.ts";

/** An error value as Go and lakes write it. */
export const WireError = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  details: Schema.optional(
    Schema.Union([
      Schema.Struct({
        workspace: Schema.String,
        delivery: Schema.Literals(["not-admitted", "uncertain"]),
      }),
      Schema.Unknown,
    ]),
  ),
});

const isWireError = Schema.is(WireError);
const LifecycleDetails = Schema.Struct({
  workspace: Schema.String,
  delivery: Schema.Literals(["not-admitted", "uncertain"]),
});

/** The bytes of each top-level member of a frame line. */
export function members(line: string): Map<string, Uint8Array> {
  const input = bytes(line);
  const scanned = Result.getOrThrow(scan(input));
  return new Map(
    (scanned.members ?? []).map((member) => [member.name, slice(input, member.value)]),
  );
}

/** A member decoded as JSON; undefined when absent. */
export function parsed(raw: Map<string, Uint8Array>, name: string): unknown {
  const value = raw.get(name);
  return value === undefined ? undefined : JSON.parse(text(value));
}

/** The frame's error value, when it has one shaped like a wire error. */
export function wireError(raw: Map<string, Uint8Array>) {
  const error = parsed(raw, "error");
  return isWireError(error) ? error : undefined;
}

function memberBytes(raw: Map<string, Uint8Array>, name: string): Uint8Array {
  const value = raw.get(name);
  if (value === undefined) throw new Error(`frame has no ${name}`);
  return value;
}

function string(raw: Map<string, Uint8Array>, name: string): string {
  return Schema.decodeUnknownSync(Schema.String)(parsed(raw, name));
}

/** A lifecycle error is the supervisor's own; any other error is forwarded from the lake. */
function supervisorError(raw: Map<string, Uint8Array>): GoJson {
  const error = wireError(raw);
  if (error?.code !== "lake-stopping" && error?.code !== "lake-restarting")
    return memberBytes(raw, "error");
  const details = Schema.decodeUnknownSync(LifecycleDetails)(error.details);
  return lifecycleError(
    details.workspace,
    error.code === "lake-restarting" ? "restart" : "stop",
    details.delivery,
  );
}

export function rebuild(line: string): string {
  const raw = members(line);
  const [first] = raw.keys();
  if (first === "content_type")
    return text(resultFrame(raw.get("result"), string(raw, "content_type")));
  if (parsed(raw, "stream") === true) return text(streamOpener(string(raw, "request_id")));
  if (parsed(raw, "done") === true) {
    const requestId = string(raw, "request_id");
    return text(
      parsed(raw, "success") === true
        ? streamEnd(requestId)
        : streamFailure(requestId, supervisorError(raw)),
    );
  }
  if (first === "error") return text(failureFrame(supervisorError(raw)));
  if (first === "ok") {
    const error = wireError(raw);
    if (error?.code === "botlake") return text(errorFrame(error.message));
    if (raw.has("error")) return text(frame({ ok: false, error: supervisorError(raw) }));
    return text(frame({ ok: true, result: memberBytes(raw, "result") }));
  }
  // A stream item: the lake's value as received.
  return text(streamItem(bytes(line.slice(0, -1))));
}

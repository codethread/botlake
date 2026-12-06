/**
 * Lake wire version 1, between the supervisor and one `runner.ts`: the launch value, control
 * lines on the runner's stdin, reply lines on its descriptor 3, and invocation frames on its
 * HTTP socket. The supervisor carries its own copy because each lake installs its own Core.
 */
import * as Result from "effect/Result";

import type { DrainReason } from "./client.ts";
import { DecodeError, decodeObject } from "./decode.ts";
import { encodeLine, encodeValue } from "./encode.ts";
import { fitsFloat64 } from "./go-value.ts";

export const lakeWireVersion = 1;

export interface Launch {
  readonly workspace: string;
  readonly generation: string;
  /** The lake's HTTP socket. */
  readonly socket: string;
  /** The supervisor's socket, for the lake's own requests. */
  readonly botlakeSocket: string;
  /** Null when the caller supplied none, as Go writes a nil map. */
  readonly env: Readonly<Record<string, string>> | null;
}

/** The `BOTLAKE_LAUNCH` environment value. */
export function encodeLaunch(launch: Launch): string {
  return new TextDecoder().decode(encodeValue({ ...launch }));
}

/** Lets a prepared lake open its socket. */
export function encodeActivate(generation: string): Uint8Array {
  return encodeLine({ v: lakeWireVersion, kind: "activate", generation });
}

/** Asks a ready lake to finish admitted work within `finishMs`, then stop. */
export function encodeDrain(generation: string, reason: DrainReason, finishMs: number): Uint8Array {
  return encodeLine({ v: lakeWireVersion, kind: "drain", generation, reason, finish_ms: finishMs });
}

/**
 * One reply line, decoded into every member any reply kind may carry, as Go does. Which members a
 * kind requires, and what a mismatch means, belongs to the lifecycle.
 */
export interface LakeReply {
  /** `prepared`, `ready`, `stopped` or `failed`; anything else is a protocol violation. */
  readonly kind: string;
  readonly v: number;
  readonly generation: string;
  readonly wireVersion: number;
  readonly name: string;
  readonly coreVersion: string;
  /** The `ready` info object's bytes, forwarded by `lake-info`. */
  readonly info: Uint8Array | undefined;
  readonly phase: string;
  /** The `failed` error value's bytes. */
  readonly error: Uint8Array | undefined;
}

export function decodeLakeReply(line: Uint8Array): Result.Result<LakeReply, DecodeError> {
  const decoded = Result.map(
    decodeObject(line, {
      v: "integer",
      kind: "string",
      generation: "string",
      wire_version: "integer",
      name: "string",
      core_version: "string",
      info: "object",
      phase: "string",
      error: "raw",
    }),
    (reply) => ({
      kind: reply.kind,
      v: reply.v,
      generation: reply.generation,
      wireVersion: reply.wire_version,
      name: reply.name,
      coreVersion: reply.core_version,
      info: reply.info,
      phase: reply.phase,
      error: reply.error,
    }),
  );
  // Go decodes `info` and `error` into `any`, where a number that overflows float64 fails.
  if (Result.isFailure(decoded)) return decoded;
  const { info, error } = decoded.success;
  if ([info, error].every((value) => value === undefined || fitsFloat64(value))) return decoded;
  return Result.fail(
    new DecodeError({ message: "json: cannot unmarshal number into Go value of type float64" }),
  );
}

/** One invocation response frame. Values stay as the lake wrote them. */
export interface InvokeFrame {
  /** `result`, `stream`, `item`, `end` or `error`; anything else is a protocol violation. */
  readonly kind: string;
  readonly invocationId: string;
  /** The value's bytes, `null` included; undefined when absent. */
  readonly value: Uint8Array | undefined;
  readonly contentType: string;
  /** The error value's bytes; undefined when absent. */
  readonly error: Uint8Array | undefined;
}

export function decodeInvokeFrame(line: Uint8Array): Result.Result<InvokeFrame, DecodeError> {
  return Result.map(
    decodeObject(line, {
      kind: "string",
      invocation_id: "string",
      value: "raw",
      content_type: "string",
      error: "raw",
    }),
    (frame) => ({
      kind: frame.kind,
      invocationId: frame.invocation_id,
      value: frame.value,
      contentType: frame.content_type,
      error: frame.error,
    }),
  );
}

/** Lake wire version 1: launch value, lifecycle control and reply lines, and invocation frames. */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { DrainReason } from "./client.ts";
import { decoder, Raw, type DecodeError } from "./envelope.ts";
import { jsonLine } from "./frames.ts";

export const lakeWireVersion = 1;

export interface Launch {
  readonly workspace: string;
  readonly generation: string;
  /** The lake's HTTP socket. */
  readonly socket: string;
  /** The supervisor's socket, for the lake's own requests. */
  readonly botlakeSocket: string;
  /** The caller's environment overlay, null when none was supplied. */
  readonly env: Readonly<Record<string, string>> | null;
}

const writeLaunch = Schema.encodeSync(
  Schema.Struct({
    workspace: Schema.String,
    generation: Schema.String,
    socket: Schema.String,
    botlakeSocket: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
  }),
);

/** The `BOTLAKE_LAUNCH` environment value. */
export function encodeLaunch(launch: Launch): string {
  return JSON.stringify(writeLaunch({ ...launch, env: launch.env ?? {} }));
}

const controlFields = { v: Schema.Literal(lakeWireVersion), generation: Schema.String };
const writeActivate = Schema.encodeSync(
  Schema.Struct({ ...controlFields, kind: Schema.Literal("activate") }),
);
const writeDrain = Schema.encodeSync(
  Schema.Struct({
    ...controlFields,
    kind: Schema.Literal("drain"),
    reason: Schema.Literals(["stop", "restart"]),
    finish_ms: Schema.Int,
  }),
);

export function encodeActivate(generation: string): Uint8Array {
  return jsonLine(writeActivate({ v: lakeWireVersion, kind: "activate", generation }));
}

export function encodeDrain(generation: string, reason: DrainReason, finishMs: number): Uint8Array {
  return jsonLine(
    writeDrain({ v: lakeWireVersion, kind: "drain", generation, reason, finish_ms: finishMs }),
  );
}

/** One control reply. The lifecycle interprets its kind and validates the handshake. */
export interface LakeReply {
  readonly kind: string;
  readonly v: number;
  readonly generation: string;
  readonly wireVersion: number;
  readonly name: string;
  readonly coreVersion: string;
  /** The `ready` info object's bytes, forwarded by `lake-info`. */
  readonly info: Uint8Array | undefined;
  readonly phase: string;
  /** The `failed` error object's bytes. */
  readonly error: Uint8Array | undefined;
}

const readLakeReply = decoder(
  Schema.Struct({
    v: Schema.optionalKey(Schema.Int),
    kind: Schema.optionalKey(Schema.String),
    generation: Schema.optionalKey(Schema.String),
    wire_version: Schema.optionalKey(Schema.Int),
    name: Schema.optionalKey(Schema.String),
    core_version: Schema.optionalKey(Schema.String),
    info: Schema.optionalKey(Raw),
    phase: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Raw),
  }),
  { info: "object-span", error: "object-span" },
);

export function decodeLakeReply(line: Uint8Array): Result.Result<LakeReply, DecodeError> {
  return Result.map(readLakeReply(line), (reply) => ({
    kind: reply.kind ?? "",
    v: reply.v ?? 0,
    generation: reply.generation ?? "",
    wireVersion: reply.wire_version ?? 0,
    name: reply.name ?? "",
    coreVersion: reply.core_version ?? "",
    info: reply.info,
    phase: reply.phase ?? "",
    error: reply.error,
  }));
}

/** One invocation response frame. Values stay as the lake wrote them. */
export interface InvokeFrame {
  /** `result`, `stream`, `item`, `end` or `error`; anything else is a protocol violation. */
  readonly kind: string;
  readonly invocationId: string;
  /** The value's bytes, `null` included; undefined when absent. */
  readonly value: Uint8Array | undefined;
  readonly contentType: string;
  readonly error: Uint8Array | undefined;
}

const readInvokeFrame = decoder(
  Schema.Struct({
    kind: Schema.String,
    invocation_id: Schema.String,
    value: Schema.optionalKey(Raw),
    content_type: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Raw),
  }),
  { value: "raw", error: "object-span" },
);

export function decodeInvokeFrame(line: Uint8Array): Result.Result<InvokeFrame, DecodeError> {
  return Result.map(readInvokeFrame(line), (frame) => ({
    kind: frame.kind,
    invocationId: frame.invocation_id,
    value: frame.value,
    contentType: frame.content_type ?? "",
    error: frame.error,
  }));
}

/**
 * Client protocol version 1: one request line from `bl`, an admin command or a lake, answered by
 * one frame, or by a stream opener, items and one terminal frame.
 */
import * as Result from "effect/Result";

import { DecodeError, decodeObject } from "./decode.ts";
import { encodeLine, Struct, type GoJson } from "./encode.ts";

export const protocolVersion = 1;

export interface Request {
  readonly requestId: string;
  readonly operation: string;
  /** `""` when absent. */
  readonly workspace: string;
  /** `""` when absent. */
  readonly cwd: string;
  /** The payload's original bytes, `null` included; undefined when absent. */
  readonly payload: Uint8Array | undefined;
}

const requestSchema = {
  protocol_version: "integer",
  request_id: "string",
  operation: "string",
  workspace: "string",
  cwd: "string",
  payload: "raw",
} as const;

/**
 * Decodes one request line: exactly one JSON object, member names exact and unrepeated, then
 * Go's version and request ID check with its message.
 */
export function decodeRequest(line: Uint8Array): Result.Result<Request, DecodeError> {
  return Result.flatMap(decodeObject(line, requestSchema), (request) =>
    request.protocol_version !== protocolVersion || request.request_id === ""
      ? Result.fail(
          new DecodeError({
            message: `protocol_version=${protocolVersion} and request_id are required`,
          }),
        )
      : Result.succeed({
          requestId: request.request_id,
          operation: request.operation,
          workspace: request.workspace,
          cwd: request.cwd,
          payload: request.payload,
        }),
  );
}

/** A request line as Go's client writes it. The payload is encoded, not forwarded. */
export function encodeRequest(
  request: Omit<Request, "payload"> & { readonly payload: GoJson },
): Uint8Array {
  return encodeLine(
    new Struct({
      protocol_version: protocolVersion,
      request_id: request.requestId,
      operation: request.operation,
      workspace: request.workspace === "" ? undefined : request.workspace,
      cwd: request.cwd === "" ? undefined : request.cwd,
      payload: request.payload,
    }),
  );
}

// Typed payloads. Go decodes each with the same strict decoder as the envelope, so an absent
// payload fails with "EOF" and a null payload decodes to zero values.

export interface LakeOptions {
  readonly env: Readonly<Record<string, string>> | undefined;
}

/** `lake-start`, `lake-install-start`, `lake-restart` and `lake-stop`. */
export function decodeLakeOptions(
  payload: Uint8Array | undefined,
): Result.Result<LakeOptions, DecodeError> {
  return decodePayload(payload, { env: "stringMap" });
}

export interface EnvChange {
  readonly name: string;
  readonly value: string | undefined;
}

/** `env-add` and `env-remove`. */
export function decodeEnvChange(
  payload: Uint8Array | undefined,
): Result.Result<EnvChange, DecodeError> {
  return decodePayload(payload, { name: "string", value: "optionalString" });
}

export interface ProcessLaunch {
  readonly owner: string;
  readonly key: string;
  /** The launch specification object's bytes; undefined when absent or null. */
  readonly launchSpec: Uint8Array | undefined;
}

/** `process.launch`. */
export function decodeProcessLaunch(
  payload: Uint8Array | undefined,
): Result.Result<ProcessLaunch, DecodeError> {
  return Result.map(
    decodePayload(payload, { owner: "string", key: "string", launch_spec: "object" }),
    (p) => ({
      owner: p.owner,
      key: p.key,
      launchSpec: p.launch_spec,
    }),
  );
}

/** `process.get`. */
export function decodeProcessHandle(
  payload: Uint8Array | undefined,
): Result.Result<{ readonly handle: string }, DecodeError> {
  return decodePayload(payload, { handle: "string" });
}

/** `process.list-owned`. */
export function decodeProcessOwner(
  payload: Uint8Array | undefined,
): Result.Result<{ readonly owner: string }, DecodeError> {
  return decodePayload(payload, { owner: "string" });
}

/** `process.cancel` and `process.acknowledge`. */
export function decodeProcessOwned(
  payload: Uint8Array | undefined,
): Result.Result<{ readonly owner: string; readonly handle: string }, DecodeError> {
  return decodePayload(payload, { owner: "string", handle: "string" });
}

function decodePayload<
  const S extends Readonly<Record<string, "string" | "optionalString" | "stringMap" | "object">>,
>(payload: Uint8Array | undefined, schema: S) {
  return decodeObject(payload ?? new Uint8Array(), schema);
}

// Frames. Member order and escaping follow Go: `Frame` is a struct, relay frames are maps.

/** A unary reply, Go's `Frame`. */
export function frame(fields: {
  readonly ok: boolean;
  readonly result?: GoJson;
  readonly error?: GoJson;
  readonly diagnostics?: string;
}): Uint8Array {
  return encodeLine(
    new Struct({
      ok: fields.ok,
      result: fields.result,
      error: fields.error,
      diagnostics: fields.diagnostics === "" ? undefined : fields.diagnostics,
    }),
  );
}

/** The supervisor's own error, Go's `errFrame`. */
export function errorFrame(message: string, diagnostics = ""): Uint8Array {
  return frame({ ok: false, error: { type: "error", code: "botlake", message }, diagnostics });
}

export type DrainReason = "stop" | "restart";
/** Whether a request interrupted by a drain reached the lake. */
export type Delivery = "not-admitted" | "uncertain";

/** The error value for a request that met a stopping or restarting lake. */
export function lifecycleError(workspace: string, reason: DrainReason, delivery: Delivery): GoJson {
  const restarting = reason === "restart";
  return {
    type: "error",
    code: restarting ? "lake-restarting" : "lake-stopping",
    message: restarting ? "Lake is restarting" : "Lake is stopping",
    details: { workspace, delivery },
  };
}

/** A unary invocation result; the value is forwarded as received, or `null` when absent. */
export function resultFrame(value: Uint8Array | undefined, contentType: string): Uint8Array {
  return encodeLine({ ok: true, result: value ?? null, content_type: contentType });
}

/** A unary invocation failure: the lake's error bytes as received, or a lifecycle error. */
export function failureFrame(error: GoJson): Uint8Array {
  return encodeLine({ ok: false, error });
}

/** Opens a stream; items follow, then one terminal frame. */
export function streamOpener(requestId: string): Uint8Array {
  return encodeLine({ protocol_version: protocolVersion, request_id: requestId, stream: true });
}

/** One stream item: the lake's value exactly as received, then a newline. */
export function streamItem(value: Uint8Array): Uint8Array {
  const line = new Uint8Array(value.length + 1);
  line.set(value);
  line[value.length] = 0x0a;
  return line;
}

/** The successful terminal frame of a stream. */
export function streamEnd(requestId: string): Uint8Array {
  return encodeLine({
    protocol_version: protocolVersion,
    request_id: requestId,
    done: true,
    success: true,
    result: null,
  });
}

/** The failed terminal frame of a stream: the lake's error bytes as received, or a lifecycle error. */
export function streamFailure(requestId: string, error: GoJson): Uint8Array {
  return encodeLine({
    protocol_version: protocolVersion,
    request_id: requestId,
    done: true,
    success: false,
    error,
  });
}

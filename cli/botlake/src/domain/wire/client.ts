/** Client wire version 1: one request line, then a unary reply or an ordered stream. */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { DecodeError, decoder, Raw } from "./envelope.ts";
import { concat, jsonLine, spliceFrame, type FrameValue } from "./frames.ts";
import { invokePayloadObjectError } from "./invocation.ts";
import { isNull } from "./raw-json.ts";

export const protocolVersion = 1;

export interface Request {
  readonly requestId: string;
  readonly operation: string;
  /** `""` when absent. */
  readonly workspace: string;
  /** `""` when absent. */
  readonly cwd: string;
  /** The payload as received, excluding absent or null non-invoke payloads. */
  readonly payload: Uint8Array | undefined;
}

const requestFields = {
  protocol_version: Schema.optionalKey(Schema.Int),
  request_id: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  workspace: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
};
const readRequest = decoder(Schema.Struct({ ...requestFields, payload: Schema.optionalKey(Raw) }), {
  payload: "raw",
});
const writeRequest = Schema.encodeSync(Schema.Struct({ ...requestFields, payload: Schema.Json }));

export function decodeRequest(line: Uint8Array): Result.Result<Request, DecodeError> {
  return Result.flatMap(readRequest(line), (request) => {
    const { request_id: requestId, operation = "", workspace = "", cwd = "", payload } = request;
    if (request.protocol_version !== protocolVersion || requestId === undefined || requestId === "")
      return Result.fail(
        new DecodeError({
          message: `protocol_version=${protocolVersion} and request_id are required`,
        }),
      );
    if (payload !== undefined && isNull(payload, { start: 0, end: payload.length })) {
      if (operation === "invoke")
        return Result.fail(new DecodeError({ message: invokePayloadObjectError }));
      return Result.succeed({ requestId, operation, workspace, cwd, payload: undefined });
    }
    return Result.succeed({ requestId, operation, workspace, cwd, payload });
  });
}

export function encodeRequest(
  request: Omit<Request, "payload"> & { readonly payload: Exclude<Schema.Json, null> },
): Uint8Array {
  return jsonLine(
    writeRequest({
      protocol_version: protocolVersion,
      request_id: request.requestId,
      operation: request.operation,
      ...(request.workspace === "" ? {} : { workspace: request.workspace }),
      ...(request.cwd === "" ? {} : { cwd: request.cwd }),
      payload: request.payload,
    }),
  );
}

const readLakeOptions = decoder(
  Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  { env: "parsed-object" },
);

/** Omitted lifecycle options select no environment override. */
export function decodeLakeOptions(
  payload: Uint8Array | undefined,
): ReturnType<typeof readLakeOptions> {
  return payload === undefined ? Result.succeed({}) : readLakeOptions(payload);
}

export interface EnvChange {
  readonly name: string;
  readonly value: string | undefined;
}

/** `env-add` and `env-remove`. The domain validates the variable name and operation. */
const readEnvChange = decoder(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.String),
  }),
);

export function decodeEnvChange(
  payload: Uint8Array | undefined,
): Result.Result<EnvChange, DecodeError> {
  return Result.map(readEnvChange(payload), ({ name, value }) => ({ name: name ?? "", value }));
}

const unaryFields = {
  ok: Schema.Boolean,
  diagnostics: Schema.optionalKey(Schema.String),
  content_type: Schema.optionalKey(Schema.String),
};
const readUnary = decoder(
  Schema.Struct({
    ...unaryFields,
    result: Schema.optionalKey(Raw),
    error: Schema.optionalKey(Raw),
  }),
  { result: "raw", error: "object-span" },
);
const writeUnary = Schema.encodeSync(
  Schema.Struct({
    ...unaryFields,
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
  }),
);
const writeUnaryHead = Schema.encodeSync(Schema.Struct(unaryFields));

export interface UnaryReply {
  readonly ok: boolean;
  readonly result: Uint8Array | undefined;
  readonly error: Uint8Array | undefined;
  readonly contentType: string;
  readonly diagnostics: string;
}

export function decodeUnary(bytes: Uint8Array): Result.Result<UnaryReply, DecodeError> {
  return Result.map(readUnary(bytes), ({ ok, result, error, diagnostics, content_type }) => ({
    ok,
    result,
    error,
    diagnostics: diagnostics ?? "",
    contentType: content_type ?? "",
  }));
}

export function frame(
  fields: {
    readonly diagnostics?: string;
  } & (
    | { readonly ok: true; readonly result: FrameValue }
    | { readonly ok: false; readonly error: FrameValue }
  ),
): Uint8Array {
  const diagnostics = fields.diagnostics === "" ? undefined : fields.diagnostics;
  return fields.ok
    ? unary(true, fields.result, undefined, diagnostics)
    : unary(false, undefined, fields.error, diagnostics);
}

export function errorFrame(message: string, diagnostics = ""): Uint8Array {
  return frame({ ok: false, error: { type: "error", code: "botlake", message }, diagnostics });
}

export type DrainReason = "stop" | "restart";
/** Whether a request interrupted by a drain reached the lake. */
export type Delivery = "not-admitted" | "uncertain";

export function lifecycleError(
  workspace: string,
  reason: DrainReason,
  delivery: Delivery,
): Schema.Json {
  const restarting = reason === "restart";
  return {
    type: "error",
    code: restarting ? "lake-restarting" : "lake-stopping",
    message: restarting ? "Lake is restarting" : "Lake is stopping",
    details: { workspace, delivery },
  };
}

export function resultFrame(value: Uint8Array | undefined, contentType: string): Uint8Array {
  return unary(true, value ?? null, undefined, undefined, contentType);
}

export function failureFrame(error: FrameValue): Uint8Array {
  return unary(false, undefined, error);
}

const streamFields = {
  protocol_version: Schema.Literal(protocolVersion),
  request_id: Schema.String,
};
const writeStreamOpener = Schema.encodeSync(
  Schema.Struct({ ...streamFields, stream: Schema.Literal(true) }),
);
const writeStreamEnd = Schema.encodeSync(
  Schema.Struct({
    ...streamFields,
    done: Schema.Literal(true),
    success: Schema.Literal(true),
    result: Schema.Null,
  }),
);
const streamFailureFields = {
  ...streamFields,
  done: Schema.Literal(true),
  success: Schema.Literal(false),
};
const writeStreamFailure = Schema.encodeSync(
  Schema.Struct({ ...streamFailureFields, error: Schema.Json }),
);
const writeStreamFailureHead = Schema.encodeSync(Schema.Struct(streamFailureFields));

export function streamOpener(requestId: string): Uint8Array {
  return jsonLine(
    writeStreamOpener({ protocol_version: protocolVersion, request_id: requestId, stream: true }),
  );
}

/** One stream item: the lake's value exactly as received, then a newline. */
export function streamItem(value: Uint8Array): Uint8Array {
  return concat([value, "\n"]);
}

export function streamEnd(requestId: string): Uint8Array {
  return jsonLine(
    writeStreamEnd({
      protocol_version: protocolVersion,
      request_id: requestId,
      done: true,
      success: true,
      result: null,
    }),
  );
}

export function streamFailure(requestId: string, error: FrameValue): Uint8Array {
  const fields = {
    protocol_version: protocolVersion,
    request_id: requestId,
    done: true,
    success: false,
  } as const;
  return error instanceof Uint8Array
    ? spliceFrame(writeStreamFailureHead(fields), "error", error)
    : jsonLine(writeStreamFailure({ ...fields, error }));
}

function unary(
  ok: boolean,
  result?: FrameValue,
  error?: FrameValue,
  diagnostics?: string,
  contentType?: string,
): Uint8Array {
  const head = {
    ok,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(contentType === undefined ? {} : { content_type: contentType }),
  };
  if (result instanceof Uint8Array) return spliceFrame(writeUnaryHead(head), "result", result);
  if (error instanceof Uint8Array) return spliceFrame(writeUnaryHead(head), "error", error);
  return jsonLine(
    writeUnary({
      ...head,
      ...(result === undefined ? {} : { result }),
      ...(error === undefined ? {} : { error }),
    }),
  );
}

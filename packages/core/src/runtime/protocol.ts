import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { encode, Fault, isFault, jsonSchema } from "../core/json.ts";
import { recordSchema } from "../core/record-schema.ts";
import { lakeWireVersion } from "./workspace-config.ts";

export const requestLimit = 16 * 1024 * 1024;
const frameLimit = 16 * 1024 * 1024;

export const environmentSchema = recordSchema(Schema.String, Schema.String);
const environment = environmentSchema.pipe(Schema.withDecodingDefaultKey(Effect.sync(() => ({}))));
const optional = Schema.optionalKey;
const nonempty = Schema.NonEmptyString;
const positive = Schema.Finite.check(Schema.isGreaterThan(0));

const invocationFields = {
  workspace: Schema.String,
  generation: optional(Schema.String),
  request_id: nonempty,
  invocation_id: optional(nonempty),
  name: nonempty,
  identity: optional(Schema.String),
  input: optional(Schema.Unknown),
  argv: optional(Schema.mutable(Schema.Array(Schema.String))),
  payloads: optional(recordSchema(nonempty, Schema.String)),
  cwd: optional(Schema.String),
  worktree_root: optional(Schema.String),
  git_common_dir: optional(Schema.String),
  env: environment,
  is_tty: optional(Schema.Boolean),
  tty_col: optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  timeout_ms: optional(positive),
  output_format: optional(Schema.Literals(["auto", "json"])),
};
const invocation = Schema.Struct(invocationFields).check(
  Schema.makeFilter(
    (value) =>
      value.argv === undefined ||
      !Object.hasOwn(value, "input") ||
      "Choose argv or input, not both",
  ),
);
export type WireInvocation = typeof invocation.Type;
export const decodeInvocation = Schema.decodeUnknownEffect(invocation, {
  onExcessProperty: "error",
});
export const readInvocation = readLine(invocation);

export const readLaunch = readLine(
  Schema.Struct({
    workspace: Schema.String,
    generation: nonempty,
    socket: nonempty,
    botlakeSocket: nonempty,
    env: environmentSchema,
  }),
);
const controlFields = { v: Schema.Literal(lakeWireVersion), generation: Schema.String };
export const readControl = readLine(
  Schema.Union([
    Schema.Struct({ ...controlFields, kind: Schema.Literal("activate") }),
    Schema.Struct({
      ...controlFields,
      kind: Schema.Literal("drain"),
      reason: Schema.Literals(["restart", "stop"]),
      finish_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ]),
);

export const readPoolEnvelope = readLine(
  Schema.Struct({
    type: Schema.Literals(["/control", "/invoke"]),
    body: Schema.Unknown,
  }),
);
export const decodePoolControl = Schema.decodeUnknownEffect(
  Schema.Struct({
    action: Schema.Literals(["start", "stop", "restart", "status", "member-status", "member-info"]),
    workspace: optional(Schema.String),
    env: environment,
  }),
  { onExcessProperty: "error" },
);

export const decodeWorkerLaunch = Schema.decodeUnknownEffect(
  Schema.Struct({
    workspace: Schema.String,
    botlakeSocket: nonempty,
    env: environmentSchema,
  }),
);
const workerRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("invoke"), dispatch: nonempty, request: invocation }),
  Schema.Struct({ kind: Schema.Literal("cancel"), dispatch: nonempty }),
  Schema.Struct({ kind: Schema.Literal("credit"), dispatch: nonempty }),
  Schema.Struct({ kind: Schema.Literal("stop") }),
]);
export type WorkerRequest = typeof workerRequest.Type;
export const decodeWorkerRequest = Schema.decodeUnknownEffect(workerRequest, {
  onExcessProperty: "error",
});

const wireError = Schema.Struct({
  type: Schema.Literal("error"),
  code: Schema.String,
  message: Schema.String,
  details: jsonSchema,
});
export type WireError = typeof wireError.Type;
const workerReply = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), info: Schema.Unknown }),
  Schema.Struct({ kind: Schema.Literal("stopped"), error: Schema.NullOr(wireError) }),
  Schema.Struct({ kind: Schema.Literal("fatal"), error: wireError }),
  Schema.Struct({
    kind: Schema.Literal("frame"),
    dispatch: nonempty,
    frame: Schema.String,
    terminal: Schema.Boolean,
  }),
]);
export type WorkerReply = typeof workerReply.Type;
export const decodeWorkerReply = Schema.decodeUnknownSync(workerReply, {
  onExcessProperty: "error",
});

export type InvocationFrame =
  | { readonly kind: "result"; readonly value: unknown; readonly text: boolean }
  | { readonly kind: "stream" }
  | { readonly kind: "item"; readonly value: unknown }
  | { readonly kind: "end" }
  | { readonly kind: "error"; readonly error: WireError; readonly streaming: boolean };

export function standaloneFrame(invocationId: string, frame: InvocationFrame): string {
  switch (frame.kind) {
    case "result":
      return frameLine({
        kind: frame.kind,
        invocation_id: invocationId,
        value: frame.value,
        ...(frame.text ? { content_type: "text/plain" } : {}),
      });
    case "item":
      return frameLine({ kind: frame.kind, invocation_id: invocationId, value: frame.value });
    case "stream":
    case "end":
      return frameLine({ kind: frame.kind, invocation_id: invocationId });
    case "error":
      return frameLine({ kind: frame.kind, invocation_id: invocationId, error: frame.error });
  }
}

export function pooledFrame(requestId: string, frame: InvocationFrame): string {
  const stream = { protocol_version: lakeWireVersion, request_id: requestId };
  switch (frame.kind) {
    case "result":
      return frameLine({
        ok: true,
        result: frame.value,
        ...(frame.text ? { content_type: "text/plain" } : {}),
      });
    case "stream":
      return frameLine({ ...stream, stream: true });
    case "item":
      return frameLine(frame.value);
    case "end":
      return frameLine({ ...stream, done: true, success: true, result: null });
    case "error":
      return frameLine(
        frame.streaming
          ? { ...stream, done: true, success: false, error: frame.error }
          : { ok: false, error: frame.error },
      );
  }
}

export function failure(error: unknown, code = "runtime"): WireError {
  return {
    type: "error",
    code: isFault(error) ? error.code : code,
    message: error instanceof Error ? error.message : String(error),
    details: isFault(error)
      ? error.details
      : error instanceof AggregateError
        ? error.errors.map((cause) => failure(cause, code))
        : null,
  };
}

function readLine<S extends Schema.Constraint>(schema: S) {
  return Schema.decodeUnknownEffect(Schema.fromJsonString(schema), { onExcessProperty: "error" });
}

function frameLine(value: unknown): string {
  const line = `${encode(value)}\n`;
  if (new TextEncoder().encode(line).byteLength > frameLimit)
    throw new Fault("response-too-large", "Invocation response frame exceeds 16 MiB");
  return line;
}

/**
 * The invocation body sent to a lake: the caller's `invoke` payload as received, with the members
 * the supervisor owns written once by the supervisor.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { DecodeError } from "./envelope.ts";
import { concat } from "./frames.ts";
import { decodeString, isString, type Member, scan } from "./raw-json.ts";

export const invokePayloadObjectError = "invoke payload must be an object";

/** Members the supervisor writes. Every caller spelling of them is removed. */
const injected = new Set(["workspace", "request_id", "generation", "invocation_id"]);

export interface InvokePayload {
  readonly bytes: Uint8Array;
  readonly members: readonly Member[];
  /** An optional workspace override; only the last supplied value can select a workspace. */
  readonly workspace: string | undefined;
}

/** Validates the `invoke` payload as one JSON object, without decoding its numbers. */
export function readInvokePayload(
  payload: Uint8Array | undefined,
): Result.Result<InvokePayload, DecodeError> {
  const bytes = payload ?? new Uint8Array();
  const scanned = scan(bytes, injected);
  if (Result.isFailure(scanned))
    return Result.fail(new DecodeError({ message: scanned.failure.message }));
  const { members } = scanned.success;
  if (members === undefined)
    return Result.fail(new DecodeError({ message: invokePayloadObjectError }));
  const last = members.findLast((member) => member.name === "workspace");
  return Result.succeed({
    bytes,
    members,
    workspace:
      last !== undefined && isString(bytes, last.value)
        ? decodeString(bytes, last.value)
        : undefined,
  });
}

export interface Injected {
  readonly workspace: string;
  readonly requestId: string;
  readonly generation: string;
  readonly invocationId: string;
}

const writeInjected = Schema.encodeSync(
  Schema.Struct({
    workspace: Schema.String,
    request_id: Schema.String,
    generation: Schema.String,
    invocation_id: Schema.String,
  }),
);

/** The caller's other members byte for byte and in order, then the injected members once each. */
export function buildInvocation(payload: InvokePayload, fields: Injected): Uint8Array {
  const parts: (string | Uint8Array)[] = ["{"];
  for (const member of payload.members) {
    if (injected.has(member.name)) continue;
    parts.push(payload.bytes.subarray(member.start, member.value.end), ",");
  }
  parts.push(
    JSON.stringify(
      writeInjected({
        workspace: fields.workspace,
        request_id: fields.requestId,
        generation: fields.generation,
        invocation_id: fields.invocationId,
      }),
    ).slice(1),
  );
  return concat(parts);
}

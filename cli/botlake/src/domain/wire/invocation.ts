/**
 * The invocation body sent to a lake: the caller's `invoke` payload as received, with the members
 * the supervisor owns written once by the supervisor.
 */
import * as Result from "effect/Result";

import { DecodeError } from "./decode.ts";
import { concat, quote } from "./encode.ts";
import { decodeString, isString, type Member, scan, slice } from "./json.ts";

/** Members the supervisor writes. Every caller spelling of them is removed. */
const injected = new Set(["workspace", "request_id", "generation", "invocation_id"]);

export interface InvokePayload {
  readonly bytes: Uint8Array;
  readonly members: readonly Member[];
  /**
   * The caller's `workspace` override: the last `workspace` member when it is a string, as Go's
   * map decoding keeps the last duplicate and ignores a non-string value.
   */
  readonly workspace: string | undefined;
}

/** Validates the `invoke` payload as one JSON object, without decoding its numbers. */
export function readInvokePayload(
  payload: Uint8Array | undefined,
): Result.Result<InvokePayload, DecodeError> {
  const bytes = payload ?? new Uint8Array();
  const scanned = scan(bytes);
  if (Result.isFailure(scanned))
    return Result.fail(new DecodeError({ message: scanned.failure.message }));
  const { members } = scanned.success;
  if (members === undefined)
    return Result.fail(new DecodeError({ message: "invoke payload must be an object" }));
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

/** The caller's other members byte for byte and in order, then the injected members once each. */
export function buildInvocation(payload: InvokePayload, fields: Injected): Uint8Array {
  const parts: (string | Uint8Array)[] = ["{"];
  for (const member of payload.members) {
    if (injected.has(member.name)) continue;
    parts.push(slice(payload.bytes, member.member), ",");
  }
  parts.push(
    `"workspace":${quote(fields.workspace)},"request_id":${quote(fields.requestId)},` +
      `"generation":${quote(fields.generation)},"invocation_id":${quote(fields.invocationId)}}`,
  );
  return concat(parts);
}

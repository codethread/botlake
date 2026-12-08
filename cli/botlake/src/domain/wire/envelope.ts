import * as Data from "effect/Data";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeString, scan, slice, type Span } from "./raw-json.ts";

/** A malformed envelope or a member that does not satisfy its wire schema. */
export class DecodeError extends Data.TaggedError("DecodeError")<{ readonly message: string }> {}

/** A validated JSON value taken directly from the incoming frame. */
export const Raw = Schema.instanceOf(Uint8Array);
const utf8 = new TextDecoder();
const integerToken = /^-?(?:0|[1-9][0-9]*)$/u;

type Projection = "raw" | "non-null-span" | "object-span" | "parsed-object";

/**
 * Only the envelope is decoded. Members selected as spans never pass through JSON.parse, even
 * when their contents would overflow a JS number or contain repeated names.
 */
export function decoder<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  projections: Readonly<Record<string, Projection>> = {},
) {
  const fields = { ...projections };
  Object.setPrototypeOf(fields, null);
  const decode = Schema.decodeUnknownResult(schema, { onExcessProperty: "error" });
  return (bytes: Uint8Array | undefined): Result.Result<S["Type"], DecodeError> => {
    if (bytes === undefined) return invalid("expected a JSON object");
    const scanned = scan(bytes);
    if (Result.isFailure(scanned)) return invalid(scanned.failure.message);
    const { members } = scanned.success;
    if (members === undefined) return invalid("expected a JSON object");
    const record: Record<string, unknown> = {};
    for (const { name, value } of members) {
      const decoded = memberValue(bytes, value, fields[name]);
      if (name === "__proto__")
        Object.defineProperty(record, name, { value: decoded, enumerable: true });
      else record[name] = decoded;
    }
    return Result.mapError(decode(record), (error) => new DecodeError({ message: error.message }));
  };
}

function memberValue(bytes: Uint8Array, span: Span, projection: Projection | undefined): unknown {
  const first = bytes[span.start];
  if (projection === "raw" || (projection === "non-null-span" && first !== 0x6e))
    return slice(bytes, span);
  if (first === 0x22) return decodeString(bytes, span);
  if (first === 0x6e) return null;
  if (first === 0x74) return true;
  if (first === 0x66) return false;
  if (first === 0x5b) return [];
  if (first === 0x7b) {
    if (projection === "parsed-object") return JSON.parse(utf8.decode(slice(bytes, span)));
    if (projection === "object-span") return slice(bytes, span);
    return {};
  }
  const token = utf8.decode(slice(bytes, span));
  // Wire counters are safe integer tokens. Keep non-integer tokens out of the number schema.
  return integerToken.test(token) ? Number(token) : Number.NaN;
}

function invalid(message: string): Result.Result<never, DecodeError> {
  return Result.fail(new DecodeError({ message }));
}

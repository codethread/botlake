import * as Data from "effect/Data";
import * as Result from "effect/Result";

import { decodeString, isNull, isObject, isString, scan, slice, type Span } from "./json.ts";

/** A message that is not valid JSON or does not match its schema. Becomes one error frame. */
export class DecodeError extends Data.TaggedError("DecodeError")<{ readonly message: string }> {}

/**
 * How one member decodes. Each mirrors the Go field type it replaces, including Go's treatment of
 * `null` and absence as the zero value.
 *
 * - `boolean`: a `bool`; null or absent is false.
 * - `string`: a string; null or absent is `""`.
 * - `optionalString`: a `*string`; null or absent is undefined.
 * - `integer`: an `int`; an integer literal within 2^53, null or absent is 0.
 * - `stringMap`: a `map[string]string`; null or absent is undefined, a null value is `""`.
 * - `object`: a `map[string]any`, kept as bytes; null or absent is undefined.
 * - `raw`: a `json.RawMessage`, kept as bytes, null included; absent is undefined.
 */
export type Field =
  | "boolean"
  | "string"
  | "optionalString"
  | "integer"
  | "stringMap"
  | "object"
  | "raw";

type Decoded<F extends Field> = F extends "boolean"
  ? boolean
  : F extends "string"
    ? string
    : F extends "optionalString"
      ? string | undefined
      : F extends "integer"
        ? number
        : F extends "stringMap"
          ? Readonly<Record<string, string>> | undefined
          : Uint8Array | undefined;

export type Schema = Readonly<Record<string, Field>>;
export type DecodedObject<S extends Schema> = { readonly [K in keyof S]: Decoded<S[K]> };

/**
 * Decodes exactly one JSON object whose members are all named in `schema`. Unlike Go's decoder,
 * names match exactly and a repeated member is rejected; Go matches names case-insensitively and
 * keeps the last duplicate. A top-level `null` decodes to the zero value of every field, as in Go.
 */
export function decodeObject<const S extends Schema>(
  bytes: Uint8Array,
  schema: S,
): Result.Result<DecodedObject<S>, DecodeError> {
  const scanned = scan(bytes);
  if (Result.isFailure(scanned)) {
    const blank =
      scanned.failure.offset >= bytes.length && bytes.every((byte) => isWhitespace(byte));
    return fail(blank ? "EOF" : scanned.failure.message);
  }
  const decoded: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(schema)) decoded[name] = zero(field);
  const { value, members } = scanned.success;
  if (isNull(bytes, value)) return Result.succeed(typed(decoded));
  if (members === undefined) return fail("json: expected an object");
  const seen = new Set<string>();
  for (const member of members) {
    const field = Object.hasOwn(schema, member.name) ? schema[member.name] : undefined;
    if (field === undefined) return fail(`json: unknown field ${JSON.stringify(member.name)}`);
    if (seen.has(member.name)) return fail(`json: duplicate field ${JSON.stringify(member.name)}`);
    seen.add(member.name);
    const result = decodeField(bytes, member.value, field);
    if (result === invalid)
      return fail(`json: field ${JSON.stringify(member.name)} must be ${describe[field]}`);
    decoded[member.name] = result;
  }
  return Result.succeed(typed(decoded));
}

/** Every schema member is set to a value of its field kind, by `zero` or `decodeField`. */
function typed<S extends Schema>(decoded: Record<string, unknown>): DecodedObject<S> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the function comment.
  return decoded as DecodedObject<S>;
}

function fail(message: string): Result.Result<never, DecodeError> {
  return Result.fail(new DecodeError({ message }));
}

const invalid = Symbol("invalid");

const describe: Readonly<Record<Field, string>> = {
  boolean: "a boolean",
  string: "a string",
  optionalString: "a string",
  integer: "an integer",
  stringMap: "an object of strings",
  object: "an object",
  raw: "a JSON value",
};

function zero(field: Field): unknown {
  if (field === "boolean") return false;
  if (field === "string") return "";
  if (field === "integer") return 0;
  return undefined;
}

const integerLiteral = /^-?(?:0|[1-9]\d*)$/u;
const utf8 = new TextDecoder();

function decodeField(bytes: Uint8Array, span: Span, field: Field): unknown {
  if (field === "raw") return slice(bytes, span);
  if (isNull(bytes, span)) return zero(field);
  switch (field) {
    case "boolean": {
      const text = utf8.decode(slice(bytes, span));
      return text === "true" ? true : text === "false" ? false : invalid;
    }
    case "string":
    case "optionalString":
      return isString(bytes, span) ? decodeString(bytes, span) : invalid;
    case "integer": {
      const text = utf8.decode(slice(bytes, span));
      const value = Number(text);
      return integerLiteral.test(text) && Number.isSafeInteger(value) ? value : invalid;
    }
    case "object":
      return isObject(bytes, span) ? slice(bytes, span) : invalid;
    case "stringMap": {
      if (!isObject(bytes, span)) return invalid;
      const object = slice(bytes, span);
      const members = scan(object);
      if (Result.isFailure(members) || members.success.members === undefined) return invalid;
      const entries: [string, string][] = [];
      for (const member of members.success.members) {
        if (isNull(object, member.value)) entries.push([member.name, ""]);
        else if (isString(object, member.value))
          entries.push([member.name, decodeString(object, member.value)]);
        else return invalid;
      }
      // Later duplicates replace earlier ones, as in a Go map; fromEntries keeps `__proto__` a key.
      const map = Object.fromEntries(entries);
      return map;
    }
  }
}

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

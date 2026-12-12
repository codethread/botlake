import * as Data from "effect/Data";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import stringify from "fast-json-stable-stringify";

import { recordSchema } from "./record-schema.ts";

export const jsonSchema: Schema.Codec<Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.mutable(Schema.Array(jsonSchema)),
    recordSchema(Schema.String, jsonSchema),
  ]),
).annotate({ identifier: "Json" });

export const attributesSchema = recordSchema(Schema.NonEmptyString, jsonSchema);

const decodeJson = Schema.decodeUnknownSync(jsonSchema);
const decodeAttributes = Schema.decodeUnknownSync(attributesSchema, { onExcessProperty: "error" });

// A worker and its installed extensions can resolve separate copies of this package.

const faultBrand = Symbol.for("@botlake/core/Fault");

export type Json = Schema.MutableJson;

export type Attributes = Record<string, Json>;

export function encode(value: unknown): string {
  return JSON.stringify(decodeJson(value));
}

export function decode(text: string): Json {
  return decodeJson(JSON.parse(text));
}

export function object(text: string): Attributes {
  return decodeAttributes(JSON.parse(text));
}

export function merge(base: Attributes, patch: Attributes): Attributes {
  const result = new Map(Object.entries(base));

  for (const [key, value] of Object.entries(patch)) {
    if (value === null) result.delete(key);
    else if (typeof value === "object" && !Array.isArray(value)) {
      const previous = result.get(key);
      result.set(
        key,
        merge(
          typeof previous === "object" && previous !== null && !Array.isArray(previous)
            ? previous
            : {},
          value,
        ),
      );
    } else result.set(key, value);
  }
  return Object.fromEntries(result);
}

export class Fault extends Data.TaggedError("Fault")<{
  readonly code: string;
  readonly message: string;
  readonly details: Json;
}> {
  readonly [faultBrand] = true;
  constructor(code: string, message: string, details: Json = null) {
    super({ code, message, details });
  }
}

export function isFault(value: unknown): value is Fault {
  return Predicate.hasProperty(value, faultBrand) && value[faultBrand] === true;
}

export function requireValue<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Fault("not-found", message);
  return value;
}

export function canonical(value: Json): string {
  return stringify(decodeJson(value));
}

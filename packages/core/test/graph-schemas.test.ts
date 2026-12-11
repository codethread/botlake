import { expect, test } from "bun:test";

import {
  attributesSchema,
  batchSchema,
  encode,
  jsonSchema,
  predicateSchema,
  schemas,
} from "@botlake/core";
import * as Schema from "effect/Schema";

const strict = { onExcessProperty: "error" } as const;

test("JSON codecs preserve the graph's normalized JSON representation", () => {
  const attributes: unknown = JSON.parse('{"fact":[1,null,{"text":"x","__proto__":1e400}]}');
  expect(Schema.decodeUnknownSync(schemas.attributes, strict)(attributes)).toEqual(
    attributesSchema.parse(attributes),
  );
  expect(encode(attributes)).toBe('{"fact":[1,null,{"text":"x"}]}');
  expect(encode(attributes)).toBe(JSON.stringify(jsonSchema.parse(attributes)));

  const hiddenValue = { fact: [{ [Symbol("not JSON")]: 1 }] };
  expect(jsonSchema.safeParse(hiddenValue).success).toBe(false);
  expect(() => encode(hiddenValue)).toThrow(Schema.SchemaError);

  for (const invalid of [{ "": true }, new Map([["fact", 1]])]) {
    expect(attributesSchema.safeParse(invalid).success).toBe(false);
    expect(() => Schema.decodeUnknownSync(schemas.attributes)(invalid)).toThrow(Schema.SchemaError);
  }
  expect(() => encode([NaN])).toThrow(Schema.SchemaError);
});

test("both authoring surfaces can emit recursive JSON Schema", () => {
  const legacy = predicateSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  const native = Schema.toJsonSchemaDocument(schemas.predicate, strict);
  expect(legacy).toHaveProperty("anyOf");
  expect(legacy).toHaveProperty("$defs");
  expect(native.definitions).toHaveProperty("Predicate");
});

test("native JSON Schema emission follows Effect's canonical optional-value encoding", () => {
  const legacyInput = batchSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  const legacyOutput = batchSchema["~standard"].jsonSchema.output({ target: "draft-2020-12" });
  const nativeInput = Schema.toJsonSchemaDocument(schemas.batch, strict).schema;
  const nativeOutput = Schema.toJsonSchemaDocument(Schema.toType(schemas.batch), strict).schema;
  expect(legacyInput).toHaveProperty("properties.burn.type", "array");
  expect(nativeInput).toHaveProperty("properties.burn.anyOf", [
    { type: "array", items: { type: "string", minLength: 1 } },
    { type: "null" },
  ]);
  expect(() => Schema.decodeUnknownSync(schemas.batch, strict)({ burn: null })).toThrow(
    Schema.SchemaError,
  );
  expect(Schema.decodeSync(Schema.toCodecJson(schemas.batch), strict)({ burn: null })).toEqual(
    batchSchema.parse({}),
  );
  const required = ["refs", "nodes", "edges", "burn"];
  expect(legacyOutput).toHaveProperty("required", required);
  expect(nativeOutput).toHaveProperty("required", required);
});

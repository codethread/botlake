import { defineExtension as native, type Extension } from "@botlake/core";
import { defineExtension as promise } from "@botlake/core/promise";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { z } from "zod";

interface Case {
  readonly name: string;
  readonly extensions: readonly [Extension, Extension];
  /** Undefined means registration must refuse the shape. */
  readonly calls?: readonly { readonly argv: readonly string[]; readonly result: Schema.Json }[];
  readonly refusalDetails?: Schema.Json;
}

const label = z.strictObject({ label: z.string() });
const labelFields = { properties: { label: { type: "string" } }, required: ["label"] };
const dictionary = z
  .record(z.string(), z.string())
  .refine((value) => Object.keys(value).length > 0);
const tagInput = z.strictObject({ title: z.string(), tags: z.array(z.string()).optional() });
const nativeTags = Schema.Struct({
  title: Schema.String,
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});
const optionalPrefix = z.strictObject({ prefix: z.string().optional(), tags: z.array(z.string()) });
const nativeOptionalPrefix = Schema.Struct({
  prefix: Schema.optionalKey(Schema.String),
  tags: Schema.Array(Schema.String),
});

export const argvShapes: readonly Case[] = [
  matching(
    "flat object with scalar flags",
    z.object({
      label: z.string(),
      count: z.number().int(),
      ratio: z.number(),
      enabled: z.boolean(),
      mode: z.string(),
    }),
    {
      argv: ["--label", "ok", "--count", "2", "--ratio", "1.5", "--enabled", "--mode", "fast"],
    },
  ),
  matching(
    "untyped scalar const and homogeneous enum",
    z.strictObject({
      label: z.literal("ok"),
      mode: z.enum(["fast", "slow"]),
    }),
    {
      schema: object({
        properties: { label: { const: "ok" }, mode: { enum: ["fast", "slow"] } },
        required: ["label", "mode"],
        additionalProperties: false,
      }),
      argv: ["--label", "ok", "--mode", "fast"],
    },
  ),
  matching("empty object", z.object({}), { nativeInput: Schema.Struct({}), argv: [] }),
  matching("closed empty object", z.strictObject({}), { nativeInput: Schema.Struct({}), argv: [] }),
  matching(
    "optional and defaulted scalar fields",
    z.strictObject({
      label: z.string().optional(),
      count: z.number().int().default(1),
    }),
    { argv: [] },
  ),
  matching("array of scalar flags", z.strictObject({ labels: z.array(z.string()) }), {
    argv: ["--labels", '["a","b"]'],
  }),
  positional(
    "required scalar followed by an optional array positional",
    nativeTags,
    tagInput,
    ["title", "tags"],
    ["Title"],
    ["Title", '["first","second"]'],
  ),
  positional(
    "optional flag alongside a required array positional",
    nativeOptionalPrefix,
    optionalPrefix,
    ["tags"],
    ['["one"]'],
    ["--prefix", "label", '["one"]'],
  ),
  defaultedArray("flag"),
  defaultedArray("positional"),
  positional(
    "odd key read by position",
    Schema.Struct({ "a=b": Schema.String }),
    z.strictObject({ "a=b": z.string() }),
    ["a=b"],
    ["ok"],
  ),
  matching("Zod record with a refinement", dictionary),
  matching("implicit open dictionary with required content", dictionary, {
    schema: object({ minProperties: 1 }),
  }),
  matching("explicit open dictionary", dictionary, {
    schema: object({ additionalProperties: true }),
  }),
  matching("explicit open object with named fields", label, {
    schema: object({ ...labelFields, additionalProperties: true }),
  }),
  matching(
    "forbidden property and minimum count",
    dictionary.refine((value) => !Object.hasOwn(value, "forbidden")),
    {
      schema: object({ properties: { forbidden: false }, minProperties: 1 }),
    },
  ),
  matching("optional false property", label, {
    schema: object({
      ...labelFields,
      properties: { ...labelFields.properties, forbidden: false },
      additionalProperties: false,
    }),
  }),
  matching("required false property", z.strictObject({ forbidden: z.never() }), {
    schema: object({
      properties: { forbidden: false },
      required: ["forbidden"],
      additionalProperties: false,
    }),
  }),
  matching(
    "optional never property",
    z.strictObject({ label: z.string(), forbidden: z.never().optional() }),
  ),
  matching("unnamed required field", dictionary, { schema: object({ required: ["sample"] }) }),
  matching("object-wide dependency", dictionary, {
    schema: object({ ...labelFields, dependentRequired: { label: ["sample"] } }),
  }),
  ...["a=b", "-leading", "has space", ""].map((key) =>
    matching(`required key ${JSON.stringify(key)}`, z.object({ [key]: z.string() })),
  ),
  matching(
    "optional key with an odd spelling",
    z.strictObject({ label: z.string(), "a=b": z.string().optional() }),
  ),
  matching(
    "catchall dictionary with a refinement",
    z
      .object({})
      .catchall(z.string())
      .refine((value) => Object.keys(value).length > 0),
  ),
  matching(
    "loose dictionary with a refinement",
    z.looseObject({}).refine((value) => Object.keys(value).length > 0),
  ),
  matching("loose object with a named field", z.looseObject({ label: z.string() })),
  matching(
    "catchall object with a named field",
    z.object({ label: z.string() }).catchall(z.string()),
  ),
  positional("optional array before another positional", nativeTags, tagInput, ["tags", "title"]),
  positional(
    "optional scalar before a required array positional",
    nativeOptionalPrefix,
    optionalPrefix,
    ["prefix", "tags"],
  ),
  positional(
    "optional scalar before another optional positional",
    Schema.Struct({
      prefix: Schema.optionalKey(Schema.String),
      suffix: Schema.optionalKey(Schema.String),
    }),
    z.strictObject({ prefix: z.string().optional(), suffix: z.string().optional() }),
    ["prefix", "suffix"],
  ),
  positional(
    "defaulted scalar before a required scalar positional",
    Schema.Struct({
      prefix: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("default"))),
      title: Schema.String,
    }),
    z.strictObject({ prefix: z.string().default("default"), title: z.string() }),
    ["prefix", "title"],
  ),
  matching(
    "flag names collide after kebab-case spelling",
    z.strictObject({ fooBar: z.string(), "foo-bar": z.string() }),
    {
      refusalDetails: { flag: "--foo-bar", fields: ["fooBar", "foo-bar"] },
    },
  ),
  matching("type and enum intersection", label, {
    schema: object({ ...labelFields, properties: { label: { type: "string", enum: ["ok", 1] } } }),
  }),
  matching("compatible type and const intersection", label, {
    schema: object({ ...labelFields, properties: { label: { type: "string", const: "ok" } } }),
  }),
  matching("compatible enum and const intersection", label, {
    schema: object({ ...labelFields, properties: { label: { enum: ["ok", "no"], const: "ok" } } }),
  }),
  matching("enum mixes scalar types", z.strictObject({ label: z.literal(["ok", 1]) }), {
    schema: object({ ...labelFields, properties: { label: { enum: ["ok", 1] } } }),
  }),
  matching("scalar at the root", z.string()),
  matching("nullable scalar", z.strictObject({ label: z.string().nullable() })),
  matching("nested object", z.strictObject({ child: label })),
  matching("union of objects and scalars", z.strictObject({ child: z.union([label, z.string()]) })),
  matching("array of nullable objects", z.strictObject({ children: z.array(label.nullable()) })),
  matching(
    "tuple instead of a scalar array",
    z.strictObject({ labels: z.tuple([z.string(), z.number()]) }),
  ),
];

function object(keywords: Record<string, unknown>): Record<string, unknown> {
  return { type: "object", ...keywords };
}

function matching(
  name: string,
  validator: z.ZodType,
  options: {
    readonly schema?: Record<string, unknown>;
    readonly nativeInput?: Schema.ConstraintCodec<unknown, unknown>;
    readonly argv?: readonly string[];
    readonly refusalDetails?: Schema.Json;
  } = {},
): Case {
  // Publish the same document on both sides, including keywords that a schema library may not emit.
  const document = () =>
    options.schema ?? validator["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  const nativeInput =
    options.nativeInput ??
    Schema.Json.check(
      Schema.makeFilter((value) => validator.safeParse(value).success, { toJsonSchema: document }),
    );
  const promiseInput = {
    "~standard": { ...validator["~standard"], jsonSchema: { input: document, output: document } },
  };
  return {
    name,
    ...(options.argv === undefined ? {} : { calls: [{ argv: options.argv, result: "accepted" }] }),
    ...(options.refusalDetails === undefined ? {} : { refusalDetails: options.refusalDetails }),
    extensions: [
      native({
        name: "native",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: nativeInput,
            handler: () => Effect.succeed("accepted"),
          });
        },
      })(),
      promise({
        name: "promise",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: promiseInput,
            handler: () => "accepted",
          });
        },
      })(),
    ],
  };
}

function positional<N extends Schema.ConstraintCodec<unknown, unknown>, P extends z.ZodType>(
  name: string,
  nativeInput: N,
  promiseInput: P,
  args: readonly (keyof N["Encoded"] & keyof z.input<P> & string)[],
  ...argLists: readonly (readonly string[])[]
): Case {
  return {
    name,
    ...(argLists.length === 0
      ? {}
      : { calls: argLists.map((argv) => ({ argv, result: "accepted" })) }),
    extensions: [
      native({
        name: "native",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: nativeInput,
            args,
            handler: () => Effect.succeed("accepted"),
          });
        },
      })(),
      promise({
        name: "promise",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: promiseInput,
            args,
            handler: () => "accepted",
          });
        },
      })(),
    ],
  };
}

function defaultedArray(spelling: "flag" | "positional"): Case {
  const args: readonly "tags"[] = spelling === "positional" ? ["tags"] : [];
  const argv = (value: string) => (spelling === "positional" ? [value] : ["--tags", value]);
  return {
    name: `defaulted array ${spelling} distinguishes omission, empty and populated arrays`,
    calls: [
      { argv: [], result: ["all"] },
      { argv: argv("[]"), result: [] },
      { argv: argv('["one"]'), result: ["one"] },
    ],
    extensions: [
      native({
        name: "native",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: Schema.Struct({
              tags: Schema.Array(Schema.String).pipe(
                Schema.withDecodingDefaultKey(Effect.succeed(["all"])),
              ),
            }),
            args,
            handler: ({ tags }) => Effect.succeed(tags),
          });
        },
      })(),
      promise({
        name: "promise",
        activate(lake) {
          lake.op({
            name: "sample",
            description: "Check argv",
            input: z.strictObject({ tags: z.array(z.string()).default(["all"]) }),
            args,
            handler: ({ tags }) => tags,
          });
        },
      })(),
    ],
  };
}

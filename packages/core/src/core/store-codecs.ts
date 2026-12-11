import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";

import { graphStruct } from "./graph-struct.ts";
import { attributesSchema } from "./json.ts";
import { recordSchema } from "./record-schema.ts";

const { String: Text, NonEmptyString, Finite } = Schema;
const strict = { onExcessProperty: "error", errors: "all" } as const;
// Preserve the persisted/R1 spelling of the nil and max UUID sentinels.
const uuidPattern =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/u;
const uuid = Text.check(
  Schema.isPattern(uuidPattern, {
    expected: "a UUID",
    toJsonSchema: () => ({ format: "uuid", pattern: uuidPattern.source }),
  }),
);
const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const state = Schema.Literals(["active", "closed", "replaced"]);
const title = Schema.Trim.pipe(Schema.decodeTo(NonEmptyString));

const nodeRow = Schema.Struct({
  id: Text,
  title: Text,
  state,
  created_at: Text,
  updated_at: Text,
  revision: Finite,
});
const referenceSource = Schema.Struct({
  lakeId: uuid,
  workspace: NonEmptyString,
  nodeId: NonEmptyString,
});
const reference = Schema.Struct({
  ...referenceSource.fields,
  revision: positiveInteger,
  observedAt: Finite,
  status: Schema.Literals(["current", "stale", "missing"]),
  kind: Schema.NullOr(NonEmptyString),
});
const nullableReference = Schema.NullOr(reference);
const edgeRow = Schema.Struct({ from_id: Text, to_id: Text, relation: Text, attributes: Text });
const snapshot = Schema.Struct({ id: Text, title: Text, state, revision: Finite });
const idRow = Schema.Struct({ id: Text });

const patchFields = {
  title: Schema.mutableKey(Schema.optional(title)),
  state: Schema.mutableKey(Schema.optional(Schema.Literals(["active", "closed"]))),
  attributes: Schema.mutableKey(Schema.optional(attributesSchema)),
  expectedRevision: Schema.mutableKey(Schema.optional(positiveInteger)),
};
const patch = Schema.Struct(patchFields);
const edgeFields = { from: NonEmptyString, to: NonEmptyString, relation: NonEmptyString };
const refs = recordSchema(NonEmptyString, NonEmptyString);
const referenceScope = Schema.Struct({
  lakeId: Schema.optional(uuid),
  workspace: Schema.optional(NonEmptyString),
}).check(
  Schema.makeFilter((scope) => scope.lakeId !== undefined || scope.workspace !== undefined, {
    message: "Select a source lake identity or routing path",
  }),
);

export const nodeSchema = Schema.Struct({
  ...nodeRow.fields,
  attributes: attributesSchema,
  reference: nullableReference,
});

export const batchSchema = batch(false);

export type Patch = typeof patch.Type;

export const rows = {
  version: Schema.decodeUnknownSync(Schema.Struct({ user_version: Finite })),
  lakeIdentity: Schema.decodeUnknownSync(Schema.Struct({ lakeId: uuid })),
  node: Schema.decodeUnknownSync(nodeRow, strict),
  attributeEntries: Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ key: Text, value: Text })),
  ),
  nullableReference: Schema.decodeUnknownSync(nullableReference, strict),
  referenceJson: Schema.decodeUnknownSync(Schema.fromJsonString(reference), strict),
  count: Schema.decodeUnknownSync(Schema.Struct({ count: offset })),
  id: Schema.decodeUnknownSync(idRow),
  ids: Schema.decodeUnknownSync(Schema.Array(idRow)),
  keys: Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ key: Text }))),
  references: Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ ...nodeRow.fields, reference: Text })),
    strict,
  ),
  snapshots: Schema.decodeUnknownSync(Schema.mutable(Schema.Array(snapshot)), strict),
  summaries: Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ ...snapshot.fields, reference: Schema.NullOr(Text) })),
    strict,
  ),
  edge: Schema.decodeUnknownSync(edgeRow, strict),
  edges: Schema.decodeUnknownSync(Schema.Array(edgeRow), strict),
};

export const inputs = {
  uuid: Schema.decodeUnknownSync(uuid),
  limit: Schema.decodeUnknownSync(positiveInteger.check(Schema.isLessThanOrEqualTo(10000))),
  positiveInteger: Schema.decodeUnknownSync(positiveInteger),
  offset: Schema.decodeUnknownSync(offset),
  text: Schema.decodeUnknownSync(NonEmptyString),
  referenceSource: Schema.decodeUnknownSync(graphStruct(referenceSource), strict),
  referenceScope: Schema.decodeUnknownSync(graphStruct(referenceScope), strict),
  referenceSnapshot: Schema.decodeUnknownSync(
    graphStruct(
      Schema.Struct({
        title,
        state,
        revision: positiveInteger,
        kind: Schema.NullOr(NonEmptyString).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
      }),
    ),
    strict,
  ),
  snapshotIds: Schema.decodeUnknownSync(
    Schema.Array(NonEmptyString).check(Schema.isMaxLength(1000)),
  ),
  create: Schema.decodeUnknownSync(graphStruct(Schema.Struct({ ...patchFields, title })), strict),
  patch: Schema.decodeUnknownSync(graphStruct(patch), strict),
  attributes: Schema.decodeUnknownSync(attributesSchema, strict),
  attributeKeys: Schema.decodeUnknownSync(Schema.NonEmptyArray(NonEmptyString)),
  batch: Schema.decodeUnknownSync(graphStruct(batch(true)), strict),
  isReferenceKinds: Schema.is(
    Schema.NonEmptyArray(NonEmptyString).check(Schema.isUnique<string>()),
  ),
};

function batch(graphKeys: boolean) {
  const struct: typeof graphStruct = graphKeys ? graphStruct : Function.identity;
  const edgeOp = Schema.Union([
    struct(
      Schema.Struct({
        op: Schema.Literal("upsert"),
        ...edgeFields,
        attributes: attributesSchema.pipe(Schema.withDecodingDefault(Effect.sync(() => ({})))),
      }),
    ),
    struct(Schema.Struct({ op: Schema.Literal("remove"), ...edgeFields })),
  ]);
  return Schema.Struct({
    refs: refs.pipe(Schema.withDecodingDefault(Effect.sync(() => ({})))),
    nodes: Schema.mutable(
      Schema.Array(struct(Schema.Struct({ ...patchFields, ref: NonEmptyString }))),
    ).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
    edges: Schema.mutable(Schema.Array(edgeOp)).pipe(
      Schema.withDecodingDefault(Effect.sync(() => [])),
    ),
    burn: Schema.mutable(Schema.Array(NonEmptyString)).pipe(
      Schema.withDecodingDefault(Effect.sync(() => [])),
    ),
  });
}

import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";

interface StructCodec extends Schema.Codec<unknown, unknown> {
  readonly fields: Schema.Struct.Fields;
}

/** Graph's strict JS inputs count inherited string keys, but not symbol metadata. */
export function graphStruct<S extends StructCodec>(
  schema: S,
): Schema.Codec<S["Type"], S["Encoded"]> {
  const fields = new Set(Object.keys(schema.fields));
  return Schema.declareConstructor<S["Type"], S["Encoded"]>()([schema], ([codec]) => {
    const decode = SchemaParser.decodeUnknownEffect(codec);
    return (input, ast, options) => {
      if (Predicate.isObject(input)) {
        for (const key in input) {
          if (!fields.has(key)) {
            return Effect.fail(new SchemaIssue.Pointer([key], new SchemaIssue.UnexpectedKey(ast)));
          }
        }
      }
      return decode(input, { ...options, onExcessProperty: "ignore" });
    };
  });
}

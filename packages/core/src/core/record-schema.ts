import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";

/** Graph records reject class instances and enumerable symbol keys, and ignore `__proto__`. */
export function recordSchema<A>(key: typeof Schema.String, value: Schema.ConstraintCodec<A>) {
  const record = Schema.Record(Schema.String, value).check(Schema.isPropertyNames(key));
  return Schema.declareConstructor<Record<string, A>>()(
    [record],
    ([codec]) => {
      const decode = SchemaParser.decodeUnknownEffect(codec);
      return (input, ast, options) => {
        if (!isPlainRecord(input))
          return Effect.fail(new SchemaIssue.InvalidType(ast, input, options));
        // Drop the reserved key before the record codec inspects its value.
        if (Object.hasOwn(input, "__proto__")) {
          const properties = Object.getOwnPropertyDescriptors(input);
          Reflect.deleteProperty(properties, "__proto__");
          return decode(Object.defineProperties({}, properties), {
            ...options,
            onExcessProperty: "error",
          });
        }
        return decode(input, { ...options, onExcessProperty: "error" });
      };
    },
    {
      expected: "a plain record",
      toCodecJson: ([codec]) =>
        Schema.link<Record<string, A>>()(codec, {
          decode: SchemaGetter.passthrough(),
          encode: SchemaGetter.passthrough(),
        }),
    },
  );
}

function isPlainRecord(input: unknown): input is Record<PropertyKey, unknown> {
  if (!Predicate.isObject(input)) return false;
  // A data property named `constructor` is legal JSON, as are cross-realm objects.
  const constructor = input.constructor;
  if (!Predicate.isFunction(constructor)) return true;
  const prototype: unknown = constructor.prototype;
  return Predicate.isObject(prototype) && Object.hasOwn(prototype, "isPrototypeOf");
}

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { standardSchemaFault } from "../runtime/standard-schema.ts";

const format = SchemaIssue.makeFormatterStandardSchemaV1();
const encodeKey = Symbol.for("@botlake/core/wake-encode/v1");

/** Inert until the selected extension registers a handler with `lake.onWake`. */
export interface WakeDefinition<Input, Payload = Input> {
  /** Persisted as the wake's handler. Keep it stable across deployments. */
  readonly name: string;
  /** Reads a persisted payload at delivery. A throw is a terminal failure, never retried. */
  readonly parse: (payload: unknown) => Payload;
  /** Checks a payload synchronously at schedule time and returns the JSON to persist. */
  readonly [encodeKey]?: (input: Input) => unknown;
}

/** Inert until the selected extension registers a handler with `lake.onWake`. */
export function defineWake<S extends Schema.ConstraintCodec<unknown, unknown>>({
  name,
  payload,
}: {
  readonly name: string;
  readonly payload: S;
}): WakeDefinition<S["Type"]> {
  const codec = Schema.toCodecJson(payload);
  const encode = Schema.encodeUnknownResult(codec, { onExcessProperty: "error" });
  const decode = Schema.decodeUnknownResult(codec, { onExcessProperty: "error" });
  return makeWake(
    name,
    (encoded) => valid(decode(encoded)),
    (input) => valid(encode(input)),
  );

  function valid<A>(result: Result.Result<A, Schema.SchemaError>): A {
    if (Result.isSuccess(result)) return result.success;
    throw standardSchemaFault(`Wake ${name} payload`, format(result.failure.issue).issues);
  }
}

/** Each constructor's `defineWake` supplies how a payload is parsed and persisted. */
export function makeWake<Input, Payload>(
  name: string,
  parse: (payload: unknown) => Payload,
  encode: (input: Input) => unknown,
): WakeDefinition<Input, Payload> {
  return { name, parse, [encodeKey]: encode };
}

export function encodeWake<Input>(wake: WakeDefinition<Input, unknown>, input: Input): unknown {
  const encode = wake[encodeKey];
  if (encode === undefined) throw new TypeError(`Wake ${wake.name} was not made by defineWake`);
  return encode(input);
}

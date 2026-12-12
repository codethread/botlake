import { defineExtension, Fault, type Call, type Json, type Lake } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { PeerFault } from "../src/runtime/peer-fault.ts";

const Input = Schema.Struct({ id: Schema.String });
const nestedEffect = ({ id }: typeof Input.Type) =>
  Effect.succeed({ answer: id === "effect" ? Effect.fail(new Fault("oops", id)) : id });

export const operationTypes = defineExtension({
  name: "operation-types",
  activate(lake) {
    lake.op({
      name: "one",
      description: "Native unary",
      input: Input,
      args: ["id"],
      output: Schema.FiniteFromString,
      handler: ({ id }, call: Call) => Effect.succeed(id.length + (call.identity?.length ?? 0)),
    });
    lake.commands({
      name: "many",
      description: "Native commands",
      commands: {
        good: {
          description: "A transformed output",
          input: Input,
          output: Schema.FiniteFromString,
          handler: ({ id }) => Effect.succeed(id.length),
        },
        wrongArg: {
          description: "Positional is not a field",
          input: Input,
          // @ts-expect-error -- The encoded input owns positional names.
          args: ["wrong"],
          handler: () => Effect.succeed(null),
        },
        wrongFlag: {
          description: "Flag is not a field",
          input: Input,
          // @ts-expect-error -- The encoded input owns flag keys.
          flags: { wrong: "renamed" },
          handler: () => Effect.succeed(null),
        },
      },
    });
    lake.commands({
      name: "bad-output",
      description: "Incompatible declared output",
      commands: {
        wrongOutput: {
          description: "Return the encoded side instead of the type",
          input: Input,
          output: Schema.FiniteFromString,
          // @ts-expect-error -- The handler must return the type side.
          handler: ({ id }) => Effect.succeed(id),
        },
      },
    });
    lake.commands({
      name: "bad-json",
      description: "No output schema means JSON",
      commands: {
        missingOutput: {
          description: "No output schema means JSON",
          input: Input,
          // @ts-expect-error -- Bigint needs an output codec.
          handler: () => Effect.succeed(1n),
        },
      },
    });
    lake.op({
      name: "hidden-effect",
      description: "Inferred success has an extra union field",
      input: Input,
      output: Input,
      // @ts-expect-error -- Structural assignability must not hide nested work in an inferred field.
      handler: ({ id }) => Effect.succeed({ id, lost: id === "" ? Effect.succeed(0) : null }),
    });
    lake.commands({
      name: "hidden-promise",
      description: "Inferred success has an extra nested property",
      commands: {
        good: {
          description: "Accept a recursive JSON type",
          input: Input,
          handler: ({ id }): Effect.Effect<Json> => Effect.succeed({ items: [{ id }] }),
        },
        lost: {
          description: "Hide a Promise behind width subtyping",
          input: Input,
          output: Schema.Struct({ inner: Input }),
          // @ts-expect-error -- Nested promises are invalid even outside properties declared by the codec.
          handler: (input) => Effect.succeed({ inner: { ...input, lost: Promise.resolve(1) } }),
        },
      },
    });
    lake.commands({
      name: "lost-effect",
      description: "Lost effect",
      commands: {
        lostEffect: {
          description: "An Effect is hidden in one branch of a record property",
          input: Input,
          output: Schema.Struct({ answer: Schema.Unknown }),
          // @ts-expect-error -- A union with a nested Effect is not settled.
          handler: nestedEffect,
        },
      },
    });
    lake.op({
      name: "array-with-work",
      description: "An array carries an extra work-bearing property",
      input: Input,
      output: Schema.Array(Schema.Finite),
      // @ts-expect-error -- Inferred work is forbidden even outside array indices.
      handler: () => Effect.succeed(Object.assign([1], { lost: Effect.void })),
    });
    lake.op({
      name: "lost-promise",
      description: "A thenable is hidden under an unknown output",
      input: Input,
      output: Schema.Unknown,
      // @ts-expect-error -- Unknown success cannot prove that the value is settled.
      handler: (): Effect.Effect<unknown> => Effect.succeed({ answer: Promise.resolve(null) }),
    });
    lake.op({
      name: "items",
      description: "Stream transformed items",
      input: Input,
      stream: true,
      output: Schema.FiniteFromString,
      handler: ({ id }) => Effect.succeed(Stream.make(id.length)),
    });
    lake.op({
      name: "wrong-items",
      description: "The output codec describes each item",
      input: Input,
      stream: true,
      output: Schema.FiniteFromString,
      // @ts-expect-error -- Each item must match the decoded output Type.
      handler: ({ id }) => Effect.succeed(Stream.make(id)),
    });
    lake.op({
      name: "not-iterable",
      description: "A declared stream must succeed with a Stream",
      input: Input,
      stream: true,
      // @ts-expect-error -- An array is a unary result, not a Stream.
      handler: ({ id }) => Effect.succeed([id]),
    });
    lake.op({
      name: "not-a-stream",
      description: "Only a declared stream accepts a Stream",
      input: Input,
      output: Schema.Unknown,
      // @ts-expect-error -- A unary handler cannot succeed with a stream.
      handler: () => Effect.succeed(Stream.empty),
    });
  },
});

// Check failure types without constructing an unmapped Effect in a checked handler body.
type Handler = Parameters<Lake["op"]>[0]["handler"];
type ExpectFalse<T extends false> = T;
export type FailureContract = [
  ExpectFalse<(() => Effect.Effect<never, Error>) extends Handler ? true : false>,
  ExpectFalse<(() => Effect.Effect<never, PeerFault>) extends Handler ? true : false>,
];

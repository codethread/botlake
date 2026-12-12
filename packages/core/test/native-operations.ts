import { defineExtension, Fault, type Call } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const internalText = Symbol("internal-text");
const Count = Schema.FiniteFromString.check(Schema.isInt());

export const nativeOperations = defineExtension({
  name: "native-operations",
  activate(lake) {
    lake.commands({
      name: "measure",
      description: "Measure an input",
      about: "Inputs are decoded before measurement.",
      primer: "Pass the encoded count.",
      commands: {
        count: {
          description: "Count items",
          input: Schema.Struct({
            count: Count.annotate({ description: "Item count" }),
            extraLabels: Schema.optionalKey(
              Schema.Array(Schema.String).annotate({ identifier: "label/list" }),
            ),
          }).annotate({ identifier: "CountInput" }),
          args: ["count"],
          flags: { extraLabels: "label" },
          output: Count.check(Schema.isGreaterThan(0)),
          handler: ({ count, extraLabels }) =>
            count === -1
              ? Effect.fail(new Fault("measure/refused", "Count refused", { count }))
              : Effect.succeed(count + (extraLabels?.length ?? 0)),
        },
        defect: {
          description: "Throw instead of failing the Effect",
          input: Schema.Struct({}),
          handler: () =>
            Effect.sync(() => {
              throw new Fault("measure/not-a-refusal", "This throw is a defect");
            }),
        },
      },
    });
    lake.op({
      name: "caller",
      description: "Read the current caller",
      input: Schema.Struct({ message: Schema.Trim }),
      args: ["message"],
      handler: ({ message }, call: Call) =>
        Effect.succeed(
          call.output.text(`${message}: ${call.identity}/${call.env["EXAMPLE_CALL_ENV"]}`),
        ),
    });
    lake.op({
      name: "argv-arrays",
      description: "Accept required arrays from argv",
      input: Schema.Struct({
        labels: Schema.Array(Schema.String),
        empty: Schema.Array(Schema.String).check(Schema.isMaxLength(0)),
      }),
      args: ["labels"],
      handler: ({ labels, empty }) => Effect.succeed({ labels, empty }),
    });
    lake.op({
      name: "encoded-keys",
      description: "Accept an encoded name for a symbol field",
      input: Schema.Struct({ [internalText]: Schema.Trim }).pipe(
        Schema.encodeKeys({ [internalText]: "text" }),
      ),
      args: ["text"],
      output: Schema.DateFromString,
      handler: ({ [internalText]: text }) => Effect.succeed(new Date(text)),
    });
    lake.op({
      name: "private-count",
      description: "Accept a scalar outside argv discovery",
      cli: false,
      input: Count,
      handler: (count) => Effect.succeed(count + 1),
    });
  },
});

export default nativeOperations();

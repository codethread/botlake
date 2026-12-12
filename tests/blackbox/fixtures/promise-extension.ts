import { defineExtension, Fault } from "@botlake/core/promise";
import * as v from "valibot";
import { z } from "zod";

export const promiseExample = defineExtension({
  name: "promise-example",
  source: import.meta.url,
  options: (suffix: string) => ({ suffix }),
  activate(lake) {
    let calls = 0;
    lake.op({
      name: "promise-echo",
      description: "Echo validated text",
      args: ["text"],
      input: z.strictObject({ text: z.string().trim().describe("Text to echo") }),
      output: z.string().toUpperCase(),
      handler: ({ text }, call) => {
        calls++;
        if (text === "refuse") throw new Fault("echo-refusal", "Refused text", { text });
        if (text === "crash") throw new Error("Unexpected echo error");
        return `${text}${lake.options.suffix}/${call.identity ?? "anonymous"}/${call.env["EXAMPLE"] ?? "none"}`;
      },
    });
    lake.op({
      name: "async-check",
      description: "Validate with an asynchronous non-Zod validator",
      cli: {
        description: "Validate a label",
        positionals: [{ name: "label", type: "string", required: true }],
      },
      input: v.strictObjectAsync({
        label: v.pipeAsync(
          v.string(),
          v.checkAsync(async (label) => label.length >= 2, "Use at least two letters"),
          v.trim(),
        ),
      }),
      handler: ({ label }) => `${calls}:${label}`,
    });
    lake.op({
      name: "promise-parity",
      description: "Transform input and validate output to the same wire value as a native codec",
      input: z.object({ text: z.string().trim() }),
      output: z.number().transform(String),
      handler: ({ text }) => text.length,
    });
    lake.op({
      name: "promise-private",
      description: "JSON-only increment",
      cli: false,
      input: v.number(),
      handler: (value) => value + 1,
    });
    lake.commands({
      name: "promise-sample",
      description: "Read one item or a sequence",
      commands: {
        one: {
          description: "Return an integer",
          input: z.strictObject({ value: z.number() }),
          output: z.number(),
          handler: ({ value }) => value,
        },
        many: {
          description: "Validate every item",
          input: z.strictObject({ bad: z.boolean().optional() }),
          output: z.number().int(),
          stream: true,
          async *handler({ bad }) {
            yield 1;
            yield 2;
            yield bad === true ? 2.5 : 3;
          },
        },
      },
    });
  },
});

export default promiseExample("!");

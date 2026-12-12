import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Fault } from "../core/json.ts";
import type { Op } from "./context.ts";
import { operationRegistrars } from "./operations.ts";

const binName = Schema.String.check(Schema.isPattern(/^\S+$/u));
const absolutePath = Schema.NonEmptyString.check(
  Schema.makeFilter(isAbsolute, { expected: "an absolute path" }),
);
const environment = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[^=\0]+$/u)),
  Schema.String,
).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})));
const binSchema = Schema.Struct({
  description: Schema.NonEmptyString,
  exec: Schema.Union([
    Schema.Struct({ path: absolutePath, env: environment }),
    Schema.Struct({
      command: Schema.String.check(Schema.isPattern(/^[^/\\\s]+$/u)),
      env: environment,
    }),
  ]),
  build: Schema.optionalKey(
    Schema.Struct({
      argv: Schema.mutable(Schema.Array(Schema.NonEmptyString)).check(Schema.isMinLength(1)),
      cwd: absolutePath,
    }),
  ),
});
const checkName = Schema.decodeSync(binName);
const decodeBin = Schema.decodeUnknownSync(binSchema, { onExcessProperty: "error" });

export type Bin = typeof binSchema.Encoded;

export class Bins {
  private readonly entries = new Map<string, typeof binSchema.Type>();

  register(name: string, bin: Bin): void {
    checkName(name);
    if (this.entries.has(name)) throw new Fault("collision", `Duplicate bin: ${name}`);
    this.entries.set(name, decodeBin(bin));
  }

  registerOperation(register: (op: Op) => void): void {
    operationRegistrars(register).commands({
      name: "bins",
      description: "Inspect extension-declared executables and build recipes",
      about:
        "Extensions declare executables and optional build recipes; listing or planning never builds or runs them.",
      primer: [
        "Inspect bins plan NAME for paths, environment and build recipe, then use botlake bin build/run NAME.",
        "Builds are explicit; runs preserve caller I/O and exit status.",
      ].join(" "),
      examples: ["botlake bin list", "botlake bin build NAME", "botlake bin run NAME [ARGS...]"],
      commands: {
        list: {
          description: "List all declared bin names and descriptions",
          input: Schema.Struct({}),
          handler: () =>
            Effect.sync(() => ({
              operation: "bins list",
              bins: [...this.entries].map(([name, bin]) => ({
                name,
                description: bin.description,
              })),
            })),
        },
        plan: {
          description: "Inspect an executable and its build recipe",
          input: Schema.Struct({ name: Schema.NonEmptyString }),
          args: ["name"],
          handler: ({ name }) => {
            const bin = this.entries.get(name);
            if (bin === undefined)
              return Effect.fail(new Fault("bin/unknown", `Unknown bin: ${name}`));
            const { exec } = bin;
            return Effect.map(
              "path" in exec ? runnable(exec.path) : Effect.succeed(null),
              (isRunnable) => ({
                operation: "bins plan",
                bin: name,
                // Embedded callers must not be able to change the registered plan.
                ...structuredClone(bin),
                runnable: isRunnable,
              }),
            );
          },
        },
      },
    });
  }
}

// -- Private helpers --

function runnable(path: string) {
  // Node's local access/stat calls have no signal API. They do not start the executable.
  return Effect.tryPromise((_signal) => access(path, constants.X_OK)).pipe(
    Effect.andThen(Effect.tryPromise((_signal) => stat(path))),
    Effect.map((stats) => stats.isFile()),
    Effect.catchTag("UnknownError", ({ cause }) =>
      cause instanceof Error &&
      "code" in cause &&
      ["ENOENT", "EACCES", "ENOTDIR"].includes(String(cause.code))
        ? Effect.succeed(false)
        : Effect.die(cause),
    ),
  );
}

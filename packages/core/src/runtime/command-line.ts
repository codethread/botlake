import { readFile } from "node:fs/promises";

import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decode, Fault, type Json } from "../core/json.ts";

const finite = Schema.decodeUnknownSync(Schema.Finite);
const nonEmpty = Schema.NonEmptyString;
const argumentShape = {
  key: Schema.optionalKey(nonEmpty),
  short: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9]*$/u))),
  type: Schema.Literals(["string", "number", "boolean", "json"]),
  required: Schema.optionalKey(Schema.Boolean),
  multiple: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
};

const commandSchema: Schema.Codec<Command> = Schema.suspend(() =>
  Schema.Struct({
    description: Schema.String,
    examples: Schema.optionalKey(Schema.mutable(Schema.Array(nonEmpty))),
    selector: Schema.optionalKey(nonEmpty),
    value: Schema.optionalKey(nonEmpty),
    flags: Schema.optionalKey(Schema.Record(nonEmpty, Schema.Struct(argumentShape))),
    positionals: Schema.optionalKey(
      Schema.mutable(Schema.Array(Schema.Struct({ name: nonEmpty, ...argumentShape }))),
    ),
    commands: Schema.optionalKey(Schema.Record(nonEmpty, commandSchema)),
  }),
);
const decodeCommand = Schema.decodeUnknownSync(commandSchema, { onExcessProperty: "error" });

interface Argument {
  name: string;
  key?: string;
  /** Exact single-dash alias, without clustering; may contain multiple letters. */
  short?: string;
  type: "string" | "number" | "boolean" | "json";
  required?: boolean;
  multiple?: boolean;
  description?: string;
}

export interface Command {
  description: string;
  examples?: string[];
  selector?: string;
  value?: string;
  flags?: Record<string, Omit<Argument, "name">>;
  positionals?: Argument[];
  commands?: Record<string, Command>;
}

export function validateCommand(input: Command): Command {
  const command = decodeCommand(input);
  function visit(node: Command, selectors: string[]): void {
    if (node.commands !== undefined) {
      if (Object.keys(node.commands).length === 0)
        throw new Fault("cli", "A command group must have subcommands");
      if (node.flags !== undefined || node.positionals !== undefined)
        throw new Fault("cli", "Flags and positionals belong on leaf commands");
      const selector = node.selector ?? "command";
      if (selectors.includes(selector))
        throw new Fault("cli", `Repeated command selector: ${selector}`);
      for (const child of Object.values(node.commands)) visit(child, [...selectors, selector]);
    } else {
      if (node.selector !== undefined) throw new Fault("cli", "A selector requires subcommands");
      const positionals = node.positionals ?? [];
      for (const [index, positional] of positionals.entries()) {
        if (positional.multiple === true && index !== positionals.length - 1)
          throw new Fault("cli", "Only the last positional can accept multiple values");
      }
      const flags = Object.entries(node.flags ?? {});
      const aliases = new Set<string>();
      for (const [, flag] of flags) {
        if (flag.short === undefined) continue;
        if (aliases.has(flag.short))
          throw new Fault("cli", `Duplicate short alias: -${flag.short}`);
        aliases.add(flag.short);
      }
      const keys = [
        ...positionals.map((positional) => positional.key ?? positional.name),
        ...flags.map(([name, flag]) => flag.key ?? name),
      ];
      for (const key of keys)
        if (selectors.includes(key))
          throw new Fault("cli", `Argument conflicts with command selector: ${key}`);
    }
  }

  visit(command, []);
  return command;
}

export function parseArgs(
  rootCommand: Command,
  rawArgs: string[],
  payloads: Record<string, string> = {},
): Effect.Effect<Record<string, Json>, Fault | Cause.UnknownError> {
  const used = new Set<string>();

  function reference(text: string): string | undefined {
    if (text === ":stdin") return "stdin";
    if (text.startsWith(":payload/")) return text.slice(9);
    return undefined;
  }
  function resolvePayload(text: string): string {
    const slot = reference(text);
    if (slot === undefined) return text;
    const payload = Object.hasOwn(payloads, slot) ? payloads[slot] : undefined;
    if (payload === undefined) throw new Fault("payload", `Missing payload: ${slot}`);
    used.add(slot);
    return payload;
  }

  function expand(value: Json): Json {
    if (typeof value === "string") return resolvePayload(value);
    if (Array.isArray(value)) return value.map((entry) => expand(entry));
    if (value !== null && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expand(entry)]));
    return value;
  }
  function node(
    command: Command,
    argv: string[],
  ): Effect.Effect<Record<string, Json>, Fault | Cause.UnknownError> {
    return Effect.gen(function* () {
      const result = new Map<string, Json>();
      const args = [...argv];
      if (command.commands !== undefined) {
        const name = args.shift();
        const child =
          name !== undefined && Object.hasOwn(command.commands, name)
            ? command.commands[name]
            : undefined;
        if (child === undefined)
          return yield* new Fault(
            "argv",
            `Expected subcommand: ${Object.keys(command.commands).join(", ")}`,
          );

        return {
          [command.selector ?? "command"]: child.value ?? name ?? "",
          ...(yield* node(child, args)),
        };
      }
      let position = 0;
      let literal = false;
      const shortFlags = new Map(
        Object.entries(command.flags ?? {}).flatMap(([name, spec]) =>
          spec.short === undefined ? [] : ([[spec.short, { name, spec }]] as const),
        ),
      );
      const value = Effect.fnUntraced(function* (text: string, type: Argument["type"]) {
        if (text.startsWith("@")) {
          const path = text.slice(1);
          text = yield* Effect.tryPromise((signal) => readFile(path, { encoding: "utf8", signal }));
        }
        if (reference(text) !== undefined) return parseValue(resolvePayload(text), type);
        return expand(parseValue(text, type));
      });

      while (args.length > 0) {
        const arg = args.shift();
        if (arg === undefined) break;
        if (arg === "--" && !literal) {
          literal = true;
          continue;
        }

        const positional = command.positionals?.[position];
        const negativeNumber =
          !literal &&
          positional?.type === "number" &&
          arg.startsWith("-") &&
          !Number.isNaN(Number(arg));
        if (!literal && arg.startsWith("-") && !negativeNumber) {
          const long = arg.startsWith("--");
          const split = arg.indexOf("=");
          const spelling = arg.slice(long ? 2 : 1, split < 0 ? undefined : split);
          const declared = long
            ? command.flags === undefined ||
              !Object.hasOwn(command.flags, spelling) ||
              command.flags[spelling] === undefined
              ? undefined
              : { name: spelling, spec: command.flags[spelling] }
            : shortFlags.get(spelling);
          if (declared === undefined) return yield* new Fault("argv", `Unknown flag: ${arg}`);
          const { name, spec } = declared;
          const raw =
            split < 0 ? (spec.type === "boolean" ? "true" : args.shift()) : arg.slice(split + 1);
          if (raw === undefined) return yield* new Fault("argv", `Missing value for ${arg}`);
          const parsed = yield* value(raw, spec.type);
          const key = spec.key ?? name;
          if (spec.multiple === true) {
            const previous = result.get(key);
            result.set(key, [...(Array.isArray(previous) ? previous : []), parsed]);
          } else {
            if (result.has(key)) return yield* new Fault("argv", `Repeated flag: --${name}`);
            result.set(key, parsed);
          }
        } else {
          const spec = positional;
          if (spec === undefined) return yield* new Fault("argv", `Unexpected positional: ${arg}`);
          const parsed = yield* value(arg, spec.type);
          const key = spec.key ?? spec.name;
          if (spec.multiple === true) {
            const previous = result.get(key);
            result.set(key, [...(Array.isArray(previous) ? previous : []), parsed]);
          } else {
            if (result.has(key)) return yield* new Fault("argv", `Repeated argument: ${key}`);
            result.set(key, parsed);
            position++;
          }
        }
      }

      for (const [name, spec] of Object.entries(command.flags ?? {}))
        if (spec.required === true && !result.has(spec.key ?? name))
          return yield* new Fault("argv", `Required flag: --${name}`);
      for (const spec of command.positionals ?? [])
        if (spec.required === true && !result.has(spec.key ?? spec.name))
          return yield* new Fault("argv", `Required positional: ${spec.name}`);

      return Object.fromEntries(result);
    });
  }

  return Effect.gen(function* () {
    const result = yield* node(rootCommand, rawArgs);
    for (const slot of Object.keys(payloads))
      if (!used.has(slot)) return yield* new Fault("payload", `Unused payload: ${slot}`);
    return result;
  });
}

// -- Private helpers --

function parseValue(text: string, type: Argument["type"]): Json {
  switch (type) {
    case "string":
      return text;
    case "number":
      if (text.trim().length === 0) throw new Fault("argv", "Expected a number");
      return finite(Number(text));
    case "boolean":
      if (text !== "true" && text !== "false")
        throw new Fault("argv", `Expected boolean, received ${text}`);
      return text === "true";
    case "json":
      return decode(text);
  }
}

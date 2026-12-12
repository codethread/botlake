import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import { Fault, isFault } from "../core/json.ts";
import type { Command } from "./command-line.ts";
import type { Context, Invocation, Op } from "./context.ts";
import { failureValue } from "./effect-bridge.ts";

/** Request facts belong to the current handler, not to the extension's lake handle. */
export interface Call extends Readonly<Omit<Invocation, "signal">> {
  readonly env: Context["env"]["bl"];
  /** The first cancellation, visible to finalizers before their Effect is interrupted. */
  readonly reason: "deadline" | "disconnect" | "shutdown" | undefined;
}

type Codec = Schema.ConstraintCodec<unknown, unknown>;
type Output = Codec | undefined;
type Field<I extends Codec> = keyof I["Encoded"] & string;

export interface Help {
  readonly description: string;
  readonly examples?: readonly string[];
}

export interface OpHelp extends Help {
  readonly name: string;
  readonly about?: string;
  readonly primer?: string;
}

export interface Spelling<F extends string> {
  /** Fields supplied by position. Other fields become kebab-case flags. */
  readonly args?: readonly F[];
  /** Override the flag name for an input field. */
  readonly flags?: Readonly<Partial<Record<F, string>>>;
}

type Leaf<I extends Codec> = Help &
  Spelling<Field<NoInfer<I>>> & {
    readonly input: I;
    readonly output?: Output;
    /** The handler returns a Stream; output describes each item. */
    readonly stream?: true;
    readonly handler: (input: I["Type"], call: Call) => Effect.Effect<unknown, Fault>;
  };

type Work =
  | Effect.Effect<unknown, unknown, unknown>
  | PromiseLike<unknown>
  | AsyncIterable<unknown>
  | Stream.Stream<unknown, unknown, unknown>;

// Do not confuse a recursive data type with an unknown value or with extra work-bearing fields.
type Seen<A, Ancestors extends readonly unknown[]> = Ancestors extends readonly [
  infer Head,
  ...infer Tail,
]
  ? Types.Equals<A, Head> extends true
    ? true
    : Seen<A, Tail>
  : false;

type OwnData<A extends object> = A extends readonly (infer Item)[]
  ? Item | A[Exclude<keyof A, keyof unknown[]>]
  : A extends ReadonlyMap<infer K, infer V>
    ? K | V | A[Exclude<keyof A, keyof Map<unknown, unknown>>]
    : A extends ReadonlySet<infer V>
      ? V | A[Exclude<keyof A, keyof Set<unknown>>]
      : A[keyof A];

export type LostWork<
  A,
  Kind = Work,
  Methods extends boolean = false,
  Ancestors extends readonly unknown[] = [],
> = unknown extends A
  ? true
  : A extends Kind
    ? true
    : A extends object
      ? Seen<A, Ancestors> extends true
        ? never
        : Methods extends true
          ? A extends (...args: never) => infer R
            ? LostWork<R, Kind, Methods, [A, ...Ancestors]>
            : LostWork<OwnData<A>, Kind, Methods, [A, ...Ancestors]>
          : LostWork<OwnData<A>, Kind, Methods, [A, ...Ancestors]>
      : never;

type Valid<A, O> = [A] extends [O extends Codec ? O["Type"] : Schema.Json]
  ? [LostWork<A>] extends [never]
    ? true
    : false
  : false;
// Inference of D captures the actual return before we test it against the declared codec.
// The contextual Leaf supplies the parameter types without widening that return to the codec's Type.
type Validate<D> = D extends { readonly handler: (...args: never) => Effect.Effect<infer A, Fault> }
  ? Valid<
      D extends { readonly stream: true }
        ? [A] extends [Stream.Stream<infer Item, Fault>]
          ? Item
          : unknown
        : A,
      D extends { readonly output: infer O } ? O : undefined
    > extends true
    ? unknown
    : { readonly handler: never }
  : unknown;

export interface OperationLake {
  op<I extends Codec, D>(
    operation: D &
      OpHelp &
      Leaf<I> &
      (
        | { readonly cli?: never }
        /** Suppress argv invocation and CLI discovery for a JSON-only operation. */
        | { readonly cli: false; readonly args?: never; readonly flags?: never }
      ) &
      NoInfer<Validate<D>>,
  ): void;
  commands<I extends Record<string, Codec>, D>(
    operation: OpHelp & {
      readonly commands: D & { readonly [K in keyof I]: Leaf<I[K]> } & NoInfer<{
          readonly [K in keyof D]: Validate<D[K]>;
        }>;
    },
  ): void;
}

// Input erasure is local to normalization: handler is called only after decoding with its input.
interface RegisteredLeaf extends Help, Spelling<string> {
  readonly input: Codec;
  readonly output?: Output;
  readonly stream?: true;
  handler(input: unknown, call: Call): Effect.Effect<unknown, Fault>;
}

export type Document = JsonSchema.Document<"draft-2020-12">;
// The generated document header and local references do not change an input's argv shape.
const argvObjectKeywords = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "title",
  "description",
]);
const argvScalarKeywords = new Set([
  "type",
  "enum",
  "const",
  "title",
  "description",
  "default",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
]);
const argvArrayKeywords = new Set([
  "type",
  "items",
  "title",
  "description",
  "default",
  "minItems",
  "maxItems",
  "uniqueItems",
]);
const flagName = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/u;
const jsonOptions = { onExcessProperty: "error" } as const;
const wireJson = Schema.decodeUnknownEffect(Schema.Json);
const wireObject = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));
const objectInput = Schema.decodeUnknownEffect(
  Schema.StructWithRest(Schema.Struct({ command: Schema.String }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);

/** Private registrar protocol is shared with the installed copy of the Promise adapter. */
export const registerOperations = Symbol.for("@botlake/core/operation-registrar/v1");

export interface NormalizedLeaf {
  readonly cli: Command | undefined;
  readonly stream: boolean;
  readonly execute: Execute;
  readonly inputSchema?: (() => Document) | undefined;
  readonly outputSchema?: (() => Document) | undefined;
}

type Registration =
  | { readonly kind: "op"; readonly leaf: NormalizedLeaf }
  | {
      readonly kind: "commands";
      readonly leaves: readonly (readonly [string, NormalizedLeaf & { cli: Command }])[];
    };

export interface OperationRegistrar extends OperationLake {
  [registerOperations](help: OpHelp, registration: Registration): void;
}

/** Normalize both author APIs into the same registry and invocation protocol. */
export function operationRegistrars(register: (op: NativeOperation) => void): OperationRegistrar {
  return {
    op(operation) {
      const document =
        operation.cli === false ? undefined : () => nativeInputDocument(operation.input);
      registerLeaf(operation, {
        cli:
          document === undefined ? undefined : nativeCommand(operation.name, operation, document),
        stream: operation.stream === true,
        execute: executor(operation),
        inputSchema: document,
        outputSchema: document === undefined ? undefined : () => outputDocument(operation),
      });
    },
    commands(operation) {
      registerGroup(
        operation,
        Object.entries<RegisteredLeaf>(operation.commands).map(([key, leaf]) => {
          const label = `${operation.name} ${key}`;
          const input = () => nativeInputDocument(leaf.input);
          return [
            key,
            {
              cli: nativeCommand(label, leaf, input),
              stream: leaf.stream === true,
              execute: executor(leaf),
              inputSchema: input,
              outputSchema: () => outputDocument(leaf),
            },
          ];
        }),
      );
    },
    [registerOperations](help, registration) {
      switch (registration.kind) {
        case "op":
          registerLeaf(help, registration.leaf);
          return;
        case "commands":
          registerGroup(help, registration.leaves);
      }
    },
  };

  function registerLeaf(help: OpHelp, leaf: NormalizedLeaf): void {
    register(
      normalized(
        help,
        leaf.cli,
        leaf.stream,
        (payload) => Effect.succeed(planLeaf(leaf, payload)),
        operationSchema(leaf),
      ),
    );
  }

  function registerGroup(
    help: OpHelp,
    entries: Extract<Registration, { kind: "commands" }>["leaves"],
  ): void {
    const byName = new Map(entries);
    const streamCommands = new Set(entries.filter(([, leaf]) => leaf.stream).map(([key]) => key));
    register({
      ...normalized(
        help,
        {
          ...helpOf(help),
          commands: Object.fromEntries(entries.map(([key, leaf]) => [key, leaf.cli])),
        },
        streamCommands.size > 0,
        (input) =>
          objectInput(input).pipe(
            Effect.mapError(schemaFault("input")),
            Effect.flatMap(({ command, ...payload }) => {
              const entry = byName.get(command);
              return entry === undefined
                ? Effect.fail(new Fault("validation", `Unknown command: ${command}`))
                : Effect.succeed(planLeaf(entry, payload));
            }),
          ),
        operationSchema({
          inputSchema: groupSchema("inputSchema", "input"),
          outputSchema: groupSchema("outputSchema", "output"),
        }),
      ),
      streamCommands,
    });

    function groupSchema(field: "inputSchema" | "outputSchema", phase: "input" | "output") {
      const schemas: Array<readonly [string, () => Document]> = [];
      for (const [key, leaf] of entries) {
        const document = leaf[field];
        // A union with missing alternatives would misdescribe the accepted inputs or outputs.
        if (document === undefined) return;
        schemas.push([key, document]);
      }
      return () =>
        choiceDocument(
          help.name,
          phase,
          schemas.map(([key, get]) => {
            const document = get();
            if (field === "outputSchema") return document;
            const schema = resolveRef(document, document.schema);
            return {
              ...document,
              schema: {
                ...schema,
                properties: { ...fieldsOf(schema), command: { const: key } },
                required: [...requiredOf(schema), "command"],
              },
            };
          }),
        );
    }
  }
}

// -- Private helpers --

export const prepareNative = Symbol("prepare native operation");
export interface NativeOperation extends Omit<Op, "invoke"> {
  readonly streamCommands?: ReadonlySet<string>;
  [prepareNative]: Prepare;
}
export type RegisteredOperation = Op | NativeOperation;

export type Answer =
  | { readonly kind: "unary"; readonly value: Schema.Json }
  | { readonly kind: "stream"; readonly items: Stream.Stream<Schema.Json, Fault> };
export interface InvocationControl {
  readonly label: string;
  reason(): unknown;
  /** The irrevocable cancellation decision, even before cleanup sees the abort. */
  revocation?(): { readonly reason: unknown } | undefined;
  report(error: unknown): void;
}

export interface NativeInvocation {
  readonly stream: boolean;
  run(call: Call, control: InvocationControl): Effect.Effect<Answer, Fault, Scope.Scope>;
}

type Prepare = (input: unknown) => Effect.Effect<NativeInvocation, Fault>;
type Execute = (
  input: unknown,
  call: Call,
  control: InvocationControl,
) => Effect.Effect<Answer, Fault, Scope.Scope>;

function planLeaf(leaf: NormalizedLeaf, payload: unknown): NativeInvocation {
  return {
    stream: leaf.stream,
    run: (call, control) => leaf.execute(payload, call, control),
  };
}

function normalized(
  help: OpHelp,
  cli: Command | undefined,
  stream: boolean,
  prepare: Prepare,
  jsonSchema: Op["jsonSchema"],
): NativeOperation {
  return {
    name: help.name,
    about: help.about ?? help.description,
    primer: help.primer,
    cli,
    jsonSchema,
    dependencies: [],
    stream,
    deadline: "standard",
    [prepareNative](input) {
      const parse = cli === undefined ? wireJson : wireObject;
      return parse(input).pipe(
        Effect.mapError(schemaFault("input")),
        Effect.flatMap((payload) => prepare(payload)),
      );
    },
  };
}

/** Only the native failure channel can send a business refusal. */
export function nativeFailure(cause: Cause.Cause<unknown>): unknown {
  const [reason, ...rest] = cause.reasons;
  if (
    rest.length === 0 &&
    reason !== undefined &&
    Cause.isFailReason(reason) &&
    isFault(reason.error)
  )
    return reason.error;
  const defect = failureValue(cause);
  return isFault(defect) ? new Error(defect.message, { cause: defect }) : defect;
}

function executor(leaf: RegisteredLeaf): Execute {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(leaf.input));
  const encode = Schema.encodeUnknownEffect(Schema.toCodecJson(leaf.output ?? Schema.Json));
  const empty = isEmptyStruct(leaf.input);
  const item = (value: unknown) =>
    (containsWork(value)
      ? Effect.fail(new Fault("validation", "output contains an Effect, Promise or stream"))
      : encode(value, jsonOptions).pipe(Effect.mapError(schemaFault("output")))
    ).pipe(Effect.flatMap((json) => validateWireOutput(json)));
  return (input, call) => {
    if (empty && (!Predicate.isObject(input) || Reflect.ownKeys(input).length > 0))
      return Effect.fail(
        new Fault("validation", "input schema validation failed", "Expected an empty object"),
      );
    return decode(input, jsonOptions).pipe(
      Effect.mapError(schemaFault("input")),
      Effect.flatMap((decoded) => {
        const work = leaf.handler(decoded, call);
        return Effect.isEffect(work)
          ? work
          : Effect.die(new TypeError("Operation handler must return an Effect"));
      }),
      Effect.flatMap((value): Effect.Effect<Answer, Fault> => {
        if (leaf.stream !== true)
          return Effect.map(item(value), (encoded) => ({ kind: "unary", value: encoded }));
        if (!isOperationStream(value))
          return Effect.die(new TypeError("Streaming operation handler must return a Stream"));
        return Effect.succeed({
          kind: "stream",
          items: value.pipe(Stream.mapEffect(item)),
        });
      }),
    );
  };
}

// The handler declaration supplies the error and environment types erased at registration.
function isOperationStream(value: unknown): value is Stream.Stream<unknown, Fault> {
  return Stream.isStream(value);
}

export function containsWork(root: unknown): boolean {
  const seen = new Set<object>();
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (
      Effect.isEffect(value) ||
      Stream.isStream(value) ||
      Predicate.isPromiseLike(value) ||
      Predicate.hasProperty(value, Symbol.asyncIterator)
    )
      return true;
    if (!Predicate.isObjectKeyword(value) || seen.has(value)) continue;
    seen.add(value);
    if (Predicate.isMap(value)) for (const [key, item] of value) pending.push(key, item);
    if (Predicate.isSet(value)) for (const item of value) pending.push(item);
    for (const key of Reflect.ownKeys(value)) pending.push(Reflect.get(value, key));
  }
  return false;
}

export function validateWireOutput(json: unknown) {
  return hasJsonKeys(json)
    ? wireJson(json).pipe(Effect.mapError(schemaFault("output")))
    : Effect.fail(new Fault("validation", "output must contain only JSON data properties"));
}

/** Schema.Json validates values; the wire also has to retain all of their own data keys. */
function hasJsonKeys(root: unknown): boolean {
  const seen = new Set<object>();
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!Predicate.isObjectKeyword(value) || seen.has(value)) continue;
    seen.add(value);
    const array = Array.isArray(value);
    let slots = 0;
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || key === "__proto__") return false;
      if (array && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length)) return false;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (field?.enumerable !== true || !("value" in field)) return false;
      pending.push(field.value);
      slots++;
    }
    if (array && slots !== value.length) return false;
  }
  return true;
}

function schemaFault(phase: "input" | "output") {
  return (error: Schema.SchemaError) =>
    new Fault("validation", `${phase} schema validation failed`, error.message);
}

function isEmptyStruct(input: Codec): boolean {
  const ast = Schema.toEncoded(input).ast;
  return (
    SchemaAST.isObjects(ast) &&
    ast.propertySignatures.length === 0 &&
    ast.indexSignatures.length === 0
  );
}

function nativeInputDocument(input: Codec): Document {
  const document = Schema.toJsonSchemaDocument(input, jsonOptions);
  const encoded = Schema.toEncoded(input).ast;
  // Core's empty Struct decoder takes only {}, not the non-nullish shape Effect exports.
  if (isEmptyStruct(input) && encoded.checks === undefined)
    return { ...document, schema: { type: "object", additionalProperties: false } };
  return document;
}

function nativeCommand(name: string, leaf: RegisteredLeaf, input: () => Document): Command {
  // Descriptions can come from the Type side even when that side isn't representable as JSON Schema.
  const decoded = Schema.toType(leaf.input).ast;
  const described = new Map(
    SchemaAST.isObjects(decoded)
      ? decoded.propertySignatures.map(({ name: key, type }) => [
          key,
          SchemaAST.resolveDescription(type),
        ])
      : [],
  );
  return deriveCommand(name, leaf, input, described);
}

export function deriveCommand(
  name: string,
  leaf: Help & Spelling<string>,
  input: (() => Document) | undefined,
  described: ReadonlyMap<PropertyKey, string | undefined> = new Map(),
): Command {
  const message = `${name}: cannot derive CLI from input; provide a CLI Command or use cli: false`;
  let document: Document | undefined;
  try {
    document = input?.();
  } catch (error) {
    throw new Fault("cli", message, error instanceof Error ? error.message : String(error));
  }
  if (document === undefined) throw new Fault("cli", message);
  const schema = resolveRef(document, document.schema);
  const { type, properties, required, additionalProperties } = schema;
  if (
    type !== "object" ||
    !onlyKeywords(schema, argvObjectKeywords) ||
    (additionalProperties !== undefined && additionalProperties !== false) ||
    (properties !== undefined && !schemaObject(properties)) ||
    (required !== undefined && !Array.isArray(required))
  )
    throw new Fault("cli", message);

  const fields = fieldsOf(schema);
  const requiredKeys = requiredOf(schema);
  const args = leaf.args ?? [];
  if (new Set(args).size !== args.length) throw new Fault("cli", message);
  for (const key of [...args, ...Object.keys(leaf.flags ?? {})])
    if (!Object.hasOwn(fields, key)) throw new Fault("cli", message);
  for (const key of requiredKeys)
    if (typeof key !== "string" || !Object.hasOwn(fields, key)) throw new Fault("cli", message);

  type Positional = NonNullable<Command["positionals"]>[number];
  const flags = new Map<string, Omit<Positional, "name">>();
  const positionals = new Map<string, Positional>();
  for (const [key, field] of Object.entries(fields)) {
    const position = args.indexOf(key);
    const positional = position >= 0;
    const alias =
      leaf.flags !== undefined && Object.hasOwn(leaf.flags, key) ? leaf.flags[key] : undefined;
    const flag =
      alias ??
      key.replaceAll(/[A-Z]/gu, (letter, at) => `${at === 0 ? "" : "-"}${letter.toLowerCase()}`);
    if (
      !schemaObject(field) ||
      (positional
        ? key.length === 0 || alias !== undefined
        : !flagName.test(key) || !flagName.test(flag))
    )
      throw new Fault("cli", message);

    const resolved = resolveRef(document, field);
    const array = resolved["type"] === "array";
    const isRequired = requiredKeys.includes(key);
    if (
      (positional && position !== args.length - 1 && (array || !isRequired)) ||
      (array && (!onlyKeywords(resolved, argvArrayKeywords) || !schemaObject(resolved["items"])))
    )
      throw new Fault("cli", message);
    const scalar = array ? resolveRef(document, resolved["items"]) : resolved;
    const scalarType = scalarArgument(scalar);
    if (scalarType === undefined) throw new Fault("cli", message);
    const description = resolved["description"] ?? described.get(key);
    const argument = {
      // One JSON argument preserves the distinction between omission and [].
      type: array ? ("json" as const) : scalarType,
      ...(isRequired ? { required: true } : {}),
      ...(typeof description === "string" ? { description } : {}),
    };
    if (positional) positionals.set(key, { name: key, ...argument });
    else {
      const previous = flags.get(flag);
      if (previous !== undefined)
        throw new Fault("cli", message, { flag: `--${flag}`, fields: [previous.key ?? flag, key] });
      flags.set(flag, { ...argument, ...(flag === key ? {} : { key }) });
    }
  }
  return {
    ...helpOf(leaf),
    ...(args.length === 0
      ? {}
      : { positionals: args.flatMap((key) => positionals.get(key) ?? []) }),
    ...(flags.size === 0 ? {} : { flags: Object.fromEntries(flags) }),
  };
}

function onlyKeywords(schema: JsonSchema.JsonSchema, allowed: ReadonlySet<string>): boolean {
  return Object.keys(schema).every((key) => allowed.has(key));
}

function schemaObject(value: unknown): value is JsonSchema.JsonSchema {
  return Predicate.isObject(value) && !Array.isArray(value);
}

type ScalarArgument = "string" | "number" | "boolean";

function scalarArgument(schema: JsonSchema.JsonSchema): ScalarArgument | undefined {
  if (!onlyKeywords(schema, argvScalarKeywords)) return;
  const [form, intersection] = (["type", "enum", "const"] as const).filter((key) =>
    Object.hasOwn(schema, key),
  );
  if (form === undefined || intersection !== undefined) return;
  switch (form) {
    case "type": {
      const type = schema["type"];
      if (type === "integer") return "number";
      if (type === "string" || type === "boolean" || type === "number") return type;
      return;
    }
    case "const":
      return scalarValueType(schema["const"]);
    case "enum": {
      const values = schema["enum"];
      if (!Array.isArray(values) || values.length === 0) return;
      const type = scalarValueType(values[0]);
      return type !== undefined && values.every((value: unknown) => scalarValueType(value) === type)
        ? type
        : undefined;
    }
  }
}

function scalarValueType(value: unknown): ScalarArgument | undefined {
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number" && Number.isFinite(value)) return "number";
  return undefined;
}

function helpOf({ description, examples }: Help): Command {
  return { description, ...(examples === undefined ? {} : { examples: [...examples] }) };
}

function fieldsOf(schema: JsonSchema.JsonSchema): Record<string, unknown> {
  const value = schema["properties"];
  return Predicate.isObject(value) ? { ...value } : {};
}

function requiredOf(schema: JsonSchema.JsonSchema): readonly unknown[] {
  const value = schema["required"];
  return Array.isArray(value) ? value : [];
}

function resolveRef(document: Document, value: unknown): JsonSchema.JsonSchema {
  if (!Predicate.isObject(value)) return {};
  const { $ref, ...schema } = value;
  const fragment = "#/$defs/";
  if (typeof $ref !== "string" || !$ref.startsWith(fragment)) return value;
  const key = decodeURIComponent($ref.slice(fragment.length))
    .replaceAll("~1", "/")
    .replaceAll("~0", "~");
  return Object.hasOwn(document.definitions, key)
    ? { ...document.definitions[key], ...schema }
    : value;
}

function outputDocument(leaf: RegisteredLeaf): Document {
  return Schema.toJsonSchemaDocument(leaf.output ?? Schema.Json, jsonOptions);
}

function documentSchema(document: Document): JsonSchema.JsonSchema {
  return {
    $schema: `https://json-schema.org/draft/${document.dialect}/schema`,
    ...document.schema,
    ...(Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }),
  };
}

function operationSchema({
  inputSchema,
  outputSchema,
}: Pick<NormalizedLeaf, "inputSchema" | "outputSchema">): Op["jsonSchema"] {
  return inputSchema === undefined && outputSchema === undefined
    ? undefined
    : () => ({
        ...(inputSchema === undefined ? {} : { input: documentSchema(inputSchema()) }),
        ...(outputSchema === undefined ? {} : { output: documentSchema(outputSchema()) }),
      });
}

function choiceDocument(
  name: string,
  phase: "input" | "output",
  documents: readonly Document[],
): Document {
  return {
    dialect: "draft-2020-12",
    definitions: {},
    schema: {
      anyOf: documents.map((document, index) =>
        Object.keys(document.definitions).length === 0
          ? document.schema
          : {
              ...documentSchema(document),
              // Embedded resources keep each command's local $refs and definitions independent.
              $id: `urn:botlake:operation:${encodeURIComponent(name)}:${phase}:${index}`,
            },
      ),
    },
  };
}

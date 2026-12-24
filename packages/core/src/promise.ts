import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { legacyContextAccess } from "./compat-r1.ts";
import { Fault } from "./core/json.ts";
import type { Mutation } from "./core/store.ts";
import type { Command } from "./runtime/command-line.ts";
import type { Processes } from "./runtime/context.ts";
import { isStream, runExactEffect, runSignalledLakeEffect } from "./runtime/effect-bridge.ts";
import type { EventData, EventHandle } from "./runtime/event-delivery.ts";
import {
  selectExtension,
  storeAccess,
  type Definition,
  type ExtensionSelection,
  type Lake as NativeLake,
  type NoRequirements,
  type PromiseRequirements,
  type Requirements,
  type Services,
  type RegistrationLake,
} from "./runtime/extension-definition.ts";
import { workAccess, type Callback, type Host } from "./runtime/extension-lifetime.ts";
import {
  awaitForeign,
  foreignFailure,
  makeForeignOwner,
  startForeignStream,
  type ForeignCleanupFailure,
} from "./runtime/foreign.ts";
import {
  containsWork,
  deriveCommand,
  registerOperations,
  validateWireOutput,
  type Answer,
  type Call as NativeCall,
  type Help,
  type InvocationControl,
  type LostWork,
  type NormalizedLeaf,
  type OpHelp,
  type Spelling,
} from "./runtime/operations.ts";
import { projectPeerCustody, type PromisePeers } from "./runtime/peer-custody-construction.ts";
import { asyncIteratorContext, enterProjectedPromise } from "./runtime/service-projection.ts";
import { standardSchemaFault } from "./runtime/standard-schema.ts";
import type { ReadTx, Settled, Tx } from "./runtime/transaction.ts";
import { awake as nativeAwake, SleptThrough } from "./sleep/awake.ts";
import { SuspensionUnsupported } from "./sleep/evidence.ts";
import type { Clock } from "./wakes/clock.ts";
import { makeWake, type WakeDefinition } from "./wakes/definition.ts";

export { withLegacyContext } from "./compat-r1.ts";
export { Fault, isFault } from "./core/json.ts";
export { optional } from "./runtime/extension-definition.ts";
export type { Host, Outcome } from "./runtime/extension-lifetime.ts";
export type { ReadTx, Tx } from "./runtime/transaction.ts";
export { SleptThrough, SuspensionUnsupported };

/**
 * Run work once and say whether a failure happened across host sleep. Success passes through.
 * A rejection becomes `SleptThrough` only when kernel clocks prove the host slept while the work
 * ran; otherwise the work's own rejection stands, unchanged. Nothing is interrupted.
 * Rejects with `SuspensionUnsupported`, before calling `work`, when sleep is unobservable.
 */
export function awake<A>(clock: Clock, work: () => Promise<A>): Promise<A> {
  const attempt = Effect.tryPromise({
    try: work,
    catch: (rejection) => new Rejected({ rejection }),
  });
  return runExactEffect(
    nativeAwake(clock, attempt).pipe(
      // Reject with the caller's own value, never a wrapper around it.
      Effect.mapError((error) => {
        if (error instanceof Rejected) return error.rejection;
        if (error instanceof SleptThrough && error.cause instanceof Rejected)
          return new SleptThrough(error.sleptMs, error.cause.rejection);
        return error;
      }),
    ),
  );
}

class Rejected extends Data.TaggedError("Rejected")<{ readonly rejection: unknown }> {}

export interface Call extends NativeCall {
  /** Aborts with the request's reason before the iterator is closed. */
  readonly signal: AbortSignal;
}

type Action = void | Promise<void>;
type Field<I extends StandardSchemaV1> = keyof StandardSchemaV1.InferInput<I> & string;

type Cli<I extends StandardSchemaV1> =
  | (Spelling<Field<NoInfer<I>>> & { readonly cli?: never })
  | { readonly cli: Command; readonly args?: never; readonly flags?: never };

type Leaf<I extends StandardSchemaV1> = Help & {
  readonly input: I;
  readonly output?: StandardSchemaV1;
  /** The handler returns an AsyncIterable; output describes each item. */
  readonly stream?: true;
  readonly handler: (input: StandardSchemaV1.InferOutput<I>, call: Call) => unknown;
};

type Validate<D> = D extends { readonly handler: (...args: never) => infer R }
  ? Valid<
      D extends { readonly stream: true }
        ? [Awaited<R>] extends [AsyncIterable<infer Item>]
          ? Item
          : unknown
        : Awaited<R>,
      D extends { readonly output: infer O extends StandardSchemaV1 }
        ? StandardSchemaV1.InferInput<O>
        : Schema.Json
    >
  : unknown;

type Valid<A, O> = [A] extends [O]
  ? [LostWork<A>] extends [never]
    ? unknown
    : { readonly handler: never }
  : { readonly handler: never };

/** The Promise author registers on the same lake as native and legacy extensions. */
export interface Lake<Options = undefined, Needs = NoRequirements> extends Pick<
  NativeLake<Options, Needs>,
  | "id"
  | "workspace"
  | "options"
  | "requires"
  | typeof legacyContextAccess
  | "join"
  | "guard"
  | "query"
  | "event"
  | "emit"
  | "onEmit"
  | "onStopping"
> {
  /** Read without taking a write lock. */
  read<A>(body: (tx: ReadTx) => A & Settled<A>): A;
  /** Run a synchronous transaction under this extension's authority. Throw to roll back. */
  write<A>(body: (tx: Tx) => A & Settled<A>): A;
  on<H extends EventHandle<"afterCommit">>(
    event: H,
    listener: (data: EventData<H>) => Action,
  ): void;
  onCommit(listener: (changes: readonly Mutation[]) => Action): void;
  /** Calls end when the waiting caller leaves or the lake stops. */
  readonly peers: PromisePeers;
  readonly processes: Processes;
  /**
   * Start work the extension owns, not the caller; resolves once admitted. It is told to stop
   * through `host.signal` and is never interrupted. A failure is reported.
   */
  background(label: string, run: (host: Host) => Action): Promise<void>;
  /**
   * Run lake-owner code and record its outcome once, in a transaction. It is told to stop
   * through `host.signal` and is never interrupted; an outcome after stop is refused and
   * reported. Resolves after settling; a caller who leaves stops waiting, not the work.
   */
  callback<A>(spec: Callback<A, A | PromiseLike<A>>): Promise<void>;
  /** Handle a durable wake. A handler failure is retried; a payload that fails to parse is not. */
  onWake<P>(wake: WakeDefinition<never, P>, run: (payload: P) => Action): void;
  /** Start after registration; once start is entered, stop is attempted even if start fails. */
  onStart(start: (host: Host) => Action, stop?: () => Action): void;
  op<I extends StandardSchemaV1, D>(
    operation: D &
      OpHelp &
      Leaf<I> &
      (Cli<I> | { readonly cli: false; readonly args?: never; readonly flags?: never }) &
      NoInfer<Validate<D>>,
  ): void;
  commands<I extends Record<string, StandardSchemaV1>, D>(
    operation: OpHelp & {
      readonly commands: D & { readonly [K in keyof I]: Leaf<I[K]> & Cli<I[K]> } & NoInfer<{
          readonly [K in keyof D]: Validate<D[K]>;
        }>;
    },
  ): void;
}

interface Spec<Options, Needs extends Requirements, Service> extends ExtensionSelection<Needs> {
  readonly activate: (lake: Lake<Options, Services<Needs, "promise">>) => Service;
}

type PromiseSpec<Options, Needs extends Requirements, Service> = Spec<Options, Needs, Service> & {
  readonly requires?: PromiseRequirements<Needs>;
  readonly activate: (
    lake: Lake<Options, Services<Needs, "promise">>,
  ) => Service & Settled<Service>;
};

export function defineExtension<Needs extends Requirements = NoRequirements, Service = undefined>(
  spec: PromiseSpec<undefined, Needs, Service> & { readonly options?: never },
): Definition<[], Service, Service>;
export function defineExtension<
  Needs extends Requirements,
  Args extends readonly unknown[],
  Options,
  Service,
>(
  spec: PromiseSpec<Options, Needs, Service> & { readonly options: (...args: Args) => Options },
): Definition<Args, Service, Service>;
export function defineExtension<
  Needs extends Requirements,
  Args extends readonly unknown[],
  Options,
  Service,
>(
  spec: PromiseSpec<Options | undefined, Needs, Service> & {
    readonly options?: (...args: Args) => Options;
  },
): Definition<Args, Service, Service> {
  return selectExtension(spec, "promise", (...args: Args) => {
    const options = spec.options?.(...args);
    return (lake, requires) =>
      activate(lake, spec.name, options, requires, spec.activate).pipe(
        Effect.map((service) => ({ native: service, promise: service })),
      );
  });
}

/**
 * The validator must run synchronously. Scheduling checks the caller's input JSON and persists
 * it unchanged; delivery validates it again and hands the handler the validated value.
 */
export function defineWake<I extends StandardSchemaV1>({
  name,
  payload,
}: {
  readonly name: string;
  readonly payload: I;
}): WakeDefinition<StandardSchemaV1.InferInput<I> & Schema.Json, StandardSchemaV1.InferOutput<I>> {
  return makeWake(name, parse, (input) => {
    // Snapshot before any user code runs: a validator may mutate its argument or an alias.
    const snapshot = structuredClone(input);
    parse(structuredClone(snapshot));
    return snapshot;
  });

  function parse(input: unknown): StandardSchemaV1.InferOutput<I> {
    const result = payload["~standard"].validate(input);
    if (Predicate.isPromiseLike(result)) {
      // The throw is the answer; nobody waits for the abandoned validation.
      void result.then(undefined, () => null);
      throw new Fault("validation", "Wake schemas must validate synchronously");
    }
    if (result.issues !== undefined)
      throw standardSchemaFault(`Wake ${name} payload`, result.issues);
    return result.value;
  }
}

// -- Private helpers --

interface RegisteredLeaf extends Help, Spelling<string> {
  readonly input: StandardSchemaV1;
  readonly output?: StandardSchemaV1;
  readonly cli?: Command;
  readonly stream?: true;
  handler(input: unknown, call: Call): unknown;
}

const activate = Effect.fnUntraced(function* <Options, Needs, Service>(
  native: RegistrationLake,
  name: string,
  options: Options,
  requires: Needs,
  register: (lake: Lake<Options, Needs>) => Service,
) {
  const { read, write, emit, report } = native[storeAccess];
  const work = native[workAccess];
  const listen = yield* work.listeners;
  let registering = true;
  const check = () => {
    work.stop.check();
    native.checkServiceCaller();
    if (registering) throw new Fault("lifecycle", "Use onStart for data access during startup");
  };
  // Lake stop already ends native peer calls; only the waiting caller is added here.
  const caller = (signal?: AbortSignal) => {
    const waiting = work.callerSignal() ?? undefined;
    if (waiting === undefined || signal === undefined) return waiting ?? signal;
    return AbortSignal.any([waiting, signal]);
  };
  const lake: Lake<Options, Needs> = {
    [legacyContextAccess]: native[legacyContextAccess],
    requires,
    id: native.id,
    workspace: native.workspace,
    options,
    ...projectPeerCustody(native, caller),
    read(body) {
      check();
      return read(body);
    },
    write(body) {
      check();
      return write(body);
    },
    join(tx, body) {
      check();
      return native.join(tx, body);
    },
    guard(guard) {
      native.guard(guard);
    },
    query(key, query) {
      native.query(key, query);
    },
    event(event) {
      native.event(event);
    },
    emit(event, data) {
      check();
      emit(event, data);
    },
    on(event, listener) {
      native.on(event, (data) => listen(() => action(() => listener(data))));
    },
    onEmit(event, listener) {
      native.onEmit(event, listener);
    },
    onCommit(listener) {
      native.onCommit((changes) => listen(() => action(() => listener(changes))));
    },
    background(label, run) {
      return runSignalledLakeEffect(
        work.background(label, (host) => action(() => run(host))),
        caller(),
      );
    },
    callback(spec) {
      return runSignalledLakeEffect(native.callback(spec), caller());
    },
    onWake(wake, listener) {
      native.onWake(wake, (data) => listen(() => action(() => listener(data))));
    },
    onStart(start, stop) {
      native.onStart(
        Effect.gen(function* () {
          const enter = yield* enterProjectedPromise();
          if (stop !== undefined) {
            yield* Effect.addFinalizer(() =>
              Effect.scoped(
                makeForeignOwner(
                  diagnostics({
                    label: `${name} cleanup`,
                    reason: () => work.stop.reason,
                    report,
                  }),
                ).pipe(
                  Effect.flatMap((cleanup) => awaitForeign(cleanup, () => action(stop))),
                  Effect.orDie,
                ),
              ).pipe(Effect.interruptible),
            );
          }
          // Startup's fiber joins its own callback, independently of the extension's stop hook.
          yield* Effect.scoped(
            makeForeignOwner(
              diagnostics({ label: `${name} start`, reason: () => work.stop.reason, report }),
            ).pipe(
              Effect.flatMap((startup) =>
                awaitForeign(startup, () => enter(() => action(() => start(work.host)))),
              ),
            ),
          );
        }),
      );
    },
    onStopping(revoke) {
      native.onStopping(() => {
        synchronous(revoke, "onStopping", report);
      });
    },
    op(op) {
      const leaf = normalize(op);
      const cli =
        op.cli === false ? undefined : (op.cli ?? deriveCommand(op.name, op, leaf.inputSchema));
      native[registerOperations](op, { kind: "op", leaf: { ...leaf, cli } });
    },
    commands(group) {
      const leaves = Object.entries<RegisteredLeaf>(group.commands).map(([key, leaf]) => {
        const normalized = normalize(leaf);
        const cli = leaf.cli ?? deriveCommand(`${group.name} ${key}`, leaf, normalized.inputSchema);
        return [key, { ...normalized, cli }] as const;
      });
      native[registerOperations](group, { kind: "commands", leaves });
    },
  };
  const service = register(lake);
  if (Effect.isEffect(service) || Predicate.isPromiseLike(service)) {
    if (Predicate.isPromiseLike(service)) void service.then(null, report);
    throw new TypeError("activate must return a synchronous service");
  }
  registering = false;
  return service;
});

function synchronous(run: () => unknown, hook: string, report: (error: unknown) => void): void {
  const value = run();
  if (value === undefined) return;
  if (Predicate.isPromiseLike(value)) void value.then(null, report);
  throw new TypeError(`${hook} must return nothing and run synchronously`);
}

function action(run: () => unknown): void | PromiseLike<void> {
  const result = run();
  if (result === undefined) return;
  if (Predicate.isPromiseLike(result)) return result.then(checkResult);
  checkResult(result);

  function checkResult(value: unknown): void {
    if (value !== undefined)
      throw new TypeError("Promise lifecycle and event callbacks must return nothing");
  }
}

function normalize(leaf: Omit<RegisteredLeaf, "cli">): Omit<NormalizedLeaf, "cli"> {
  return {
    stream: leaf.stream === true,
    execute: (payload, call, control) => execute(leaf, payload, call, control),
    inputSchema: standardDocument(leaf.input, "input"),
    outputSchema: standardDocument(leaf.output, "output"),
  };
}

function standardDocument(schema: StandardSchemaV1 | undefined, direction: "input" | "output") {
  const props = schema?.["~standard"];
  if (props === undefined || !("jsonSchema" in props)) return;
  if (!hasJsonConverter(props.jsonSchema))
    throw new TypeError("Invalid Standard JSON Schema converter");
  const converter = props.jsonSchema;
  return () => JsonSchema.fromSchemaDraft2020_12(converter[direction]({ target: "draft-2020-12" }));
}

function hasJsonConverter(value: unknown): value is StandardJSONSchemaV1.Converter {
  return (
    Predicate.hasProperty(value, "input") &&
    typeof value.input === "function" &&
    Predicate.hasProperty(value, "output") &&
    typeof value.output === "function"
  );
}

function diagnostics(control: InvocationControl) {
  return {
    ...control,
    report: ({ owner, kind, cause }: ForeignCleanupFailure) => {
      control.report(new Error(`${owner}: foreign work ${kind}`, { cause }));
    },
  };
}

const execute = Effect.fnUntraced(function* (
  leaf: RegisteredLeaf,
  payload: unknown,
  call: NativeCall,
  control: InvocationControl,
): Effect.fn.Return<Answer, Fault, Scope.Scope> {
  const owner = yield* makeForeignOwner(diagnostics(control));
  // Validators, the handler and its iterator all run as the caller.
  const enter = yield* enterProjectedPromise();
  const input = yield* validate(leaf.input, payload, "input");
  const { reason, ...facts } = call;
  if (reason !== undefined) return yield* Effect.interrupt;
  const foreignCall: Call = {
    ...facts,
    get reason() {
      return call.reason;
    },
    signal: owner.signal,
  };
  const run = () => enter(() => leaf.handler(input, foreignCall));
  if (leaf.stream !== true) {
    const result = yield* awaitForeign(owner, run);
    return { kind: "unary", value: yield* item(result) };
  }
  const { stream } = yield* startForeignStream(
    owner,
    () => {
      const result = run();
      const wrap = (value: unknown) => asyncIteratorContext(requireIterable(value), enter);
      return Predicate.isPromiseLike(result) ? result.then(wrap) : wrap(result);
    },
    (error) => error,
    "owner",
  ).pipe(Effect.matchEffect({ onFailure: foreignFailure, onSuccess: Effect.succeed }));
  return {
    kind: "stream",
    items: stream.pipe(
      Stream.catch((error) => Stream.fromEffect(foreignFailure(error))),
      Stream.mapEffect(item),
    ),
  };

  function requireIterable(value: unknown): AsyncIterable<unknown> {
    if (!isStream(value))
      throw new TypeError("Streaming operation handler must return an AsyncIterable");
    return {
      [Symbol.asyncIterator]() {
        const iterator = enter(() => value[Symbol.asyncIterator]());
        const close = iterator.return?.bind(iterator);
        return {
          next: () => enter(() => iterator.next()),
          ...(close === undefined ? {} : { return: () => enter(close) }),
        };
      },
    };
  }

  function validate(schema: StandardSchemaV1, value: unknown, phase: "input" | "output") {
    return awaitForeign(owner, () => enter(() => schema["~standard"].validate(value))).pipe(
      Effect.flatMap((validation) =>
        validation.issues === undefined
          ? Effect.succeed(validation.value)
          : Effect.fail(standardSchemaFault(phase, validation.issues)),
      ),
    );
  }

  function item(value: unknown) {
    const lost = new Fault("validation", "output contains an Effect, Promise or stream");
    if (containsWork(value)) return Effect.fail(lost);
    const validated =
      leaf.output === undefined ? Effect.succeed(value) : validate(leaf.output, value, "output");
    return validated.pipe(
      Effect.flatMap((output) =>
        containsWork(output) ? Effect.fail(lost) : validateWireOutput(output),
      ),
    );
  }
});

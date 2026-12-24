import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";

import { selectAsLegacy, type LegacyContextAccess } from "../compat-r1.ts";
import { Fault, isFault } from "../core/json.ts";
import type { NamedQuery } from "../core/query.ts";
import type { Mutation } from "../core/store.ts";
import type { WakeDefinition } from "../wakes/definition.ts";
import type { Context, Extension, RuntimeExtension } from "./context.ts";
import type { EventData, EventHandle, EventInput } from "./event-delivery.ts";
import type { workAccess, Callback, Host, WorkAccess } from "./extension-lifetime.ts";
import type { LostWork, OperationLake, OperationRegistrar } from "./operations.ts";
import type { Peers, Processes } from "./peer-custody.ts";
import type { NativeProjection, PromiseProjection } from "./service-projection.ts";
import type { ReadTx, Settled, Tx } from "./transaction.ts";

const definitionKey = Symbol.for("@botlake/core/definition/v1");
const selectionKey = Symbol.for("@botlake/core/selection/v1");

interface Provenance {
  readonly name: string;
  readonly source?: string | undefined;
}

/** Call in lake.ts to select and configure; reference the definition itself in requires. */
export interface Definition<
  Args extends readonly unknown[] = [],
  Service = unknown,
  Face = unknown,
> {
  (...args: Args): Selected<Face>;
  readonly [definitionKey]: Provenance;
  readonly [services]?: { readonly native: Service; readonly promise: Face };
}

declare const services: unique symbol;
declare const noPromiseFace: unique symbol;

type AnyDefinition = Definition<never>;
type Selected<Face> = RuntimeExtension<Face> & { readonly [selectionKey]: NativeRegistration };
type LegacySelection = Extension & { readonly [selectionKey]?: never };

export interface Optional<D extends AnyDefinition> {
  readonly optional: D;
}

type Requirement = AnyDefinition | LegacySelection | Optional<AnyDefinition>;
export type Requirements = Readonly<Record<string, Requirement>>;
export type NoRequirements = Record<symbol, never>;
export type ServiceMode = "native" | "promise";

export type Services<Needs extends Requirements, Mode extends ServiceMode> = {
  readonly [K in keyof Needs]: ServiceOf<Needs[K], Mode>;
};

type ServiceOf<R, Mode extends ServiceMode> =
  R extends Optional<infer D>
    ? ServiceOf<D, Mode> | undefined
    : R extends Definition<never, infer Native, infer Face>
      ? Mode extends "native"
        ? Native
        : Face
      : R extends RuntimeExtension<infer Service>
        ? Service
        : undefined;

type EffectWork = { readonly "~effect/Effect": unknown } | { readonly "~effect/Stream": unknown };
type DefaultFace<Service> = [LostWork<Service, EffectWork, true>] extends [never]
  ? Service
  : typeof noPromiseFace;

export type PromiseRequirements<Needs extends Requirements> = {
  readonly [K in keyof Needs]: typeof noPromiseFace extends Extract<
    ServiceOf<Needs[K], "promise">,
    typeof noPromiseFace
  >
    ? "Declare a promise face on this dependency"
    : Needs[K];
};

type Lifecycle = Effect.Effect<void, Fault, Scope.Scope>;

export const storeAccess = Symbol.for("@botlake/core/store-access/v1");

interface StoreAccess {
  read<A>(this: void, body: (tx: ReadTx) => A & Settled<A>): A;
  write<A>(this: void, body: (tx: Tx) => A & Settled<A>): A;
  report(this: void, error: unknown): void;
  emit<H extends EventHandle<"afterCommit">>(
    this: void,
    event: H,
    data: NoInfer<EventInput<H>>,
  ): void;
  /** Lake-owner access, with none of the extension's authority. */
  readonly host: Pick<Host, "read" | "write">;
}

export interface StoreLake extends NativeStore {
  readonly [storeAccess]: StoreAccess;
}

interface NativeStore {
  /** Read without taking a SQLite write lock. */
  read<A>(body: (tx: ReadTx) => A & Settled<A>): Effect.Effect<A, Fault>;
  /** Write under this extension's authority. A throw rolls back before it reaches the caller. */
  write<A>(body: (tx: Tx) => A & Settled<A>): Effect.Effect<A, Fault>;
  /** Participate synchronously in a caller's transaction under this extension's authority. */
  join<A>(tx: Tx, body: (tx: Tx) => A & Settled<A>): A;
  guard(check: (change: Mutation, tx: ReadTx) => undefined): void;
  query(name: string, query: NamedQuery): void;
  event(event: EventHandle): void;
  emit<H extends EventHandle<"afterCommit">>(event: H, data: NoInfer<EventInput<H>>): void;
  on<H extends EventHandle<"afterCommit">>(
    event: H,
    listener: (data: EventData<H>) => Effect.Effect<void, Fault>,
  ): void;
  onEmit<H extends EventHandle<"transactional">>(
    event: H,
    listener: (data: EventData<H>, tx: Tx) => undefined,
  ): void;
  onCommit(listener: (changes: readonly Mutation[]) => Effect.Effect<void, Fault>): void;
}

/** The extension's handle during registration. Data work belongs in onStart. */
export interface Lake<Options = undefined, Needs = NoRequirements>
  extends NativeStore, OperationLake, LegacyContextAccess {
  readonly requires: Needs;
  readonly bridge: NativeProjection;
  readonly id: string;
  readonly workspace: string;
  readonly options: Options;
  readonly peers: Peers;
  readonly processes: Processes;
  readonly [workAccess]: WorkAccess;
  /** Handle a durable wake. A handler failure is retried; a payload that fails to parse is not. */
  onWake<P>(wake: WakeDefinition<never, P>, run: (payload: P) => Effect.Effect<void, Fault>): void;
  /**
   * Start transient work the extension owns, not the caller. Interrupted when the lake stops;
   * a failure is reported. Refused during registration and once the lake starts stopping.
   */
  background(label: string, work: Effect.Effect<void, Fault>): Effect.Effect<void, Fault>;
  /**
   * Run lake-owner code and record its outcome once, in a transaction. It is never interrupted:
   * a stop aborts `host.signal`, and an outcome that arrives after it is refused and reported.
   */
  callback<A>(
    spec: Callback<A, A | PromiseLike<A> | Effect.Effect<A, unknown>>,
  ): Effect.Effect<void, Fault>;
  onStart(work: Lifecycle): void;
  /** Revoke synchronously before drain. Do not return an Effect or a promise. */
  onStopping(revoke: () => undefined): void;
}

export type Dependency =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "legacy-binding"; readonly binding: RuntimeExtension<unknown> }
  | { readonly kind: "definition"; readonly definition: AnyDefinition; readonly optional: boolean };

export interface Offer {
  readonly native: unknown;
  readonly promise: unknown;
  publish(context: Context): void;
}

type DependencyLookup = (requirement: Dependency, mode: ServiceMode) => unknown;

export interface NativeRegistration {
  readonly definition: AnyDefinition;
  readonly dependencies: ReadonlyMap<string, Dependency>;
  readonly invalid: Fault | undefined;
  readonly facade: Extension["activate"];
  activate(
    lake: RegistrationLake,
    lookup: DependencyLookup,
  ): Effect.Effect<Offer, Fault, Scope.Scope>;
  release(context: Context): void;
}

export function optional<D extends AnyDefinition>(definition: D): Optional<D> {
  return { optional: definition };
}

export type RegistrationLake = Omit<Lake<unknown>, "options" | "requires"> &
  OperationRegistrar &
  StoreLake & {
    checkServiceCaller(): void;
    readonly promiseProjection: PromiseProjection;
  };

export interface ExtensionSelection<Needs extends Requirements> {
  readonly name: string;
  readonly source?: string;
  readonly requires?: Needs;
}

interface ExtensionSpec<
  Options,
  Needs extends Requirements,
  Service,
> extends ExtensionSelection<Needs> {
  readonly activate: (
    lake: Lake<Options, Services<Needs, "native">>,
  ) =>
    | (Service & NoInfer<Settled<Service>>)
    | Effect.Effect<Service & NoInfer<Settled<Service>>, Fault, Scope.Scope>;
}

export function defineExtension<
  Needs extends Requirements = NoRequirements,
  Args extends readonly unknown[] = [],
  Options = undefined,
  Service = void,
  Face = never,
>(
  spec: ExtensionSpec<Options, Needs, Service> & {
    readonly options?: (...args: Args) => Options;
    readonly promise: (
      service: NoInfer<Service>,
      bridge: PromiseProjection,
    ) => Face & NoInfer<Settled<Face>>;
  },
): Definition<Args, Service, Face>;
export function defineExtension<
  Needs extends Requirements = NoRequirements,
  Args extends readonly unknown[] = [],
  Options = undefined,
  Service = void,
>(
  spec: ExtensionSpec<Options, Needs, Service> & {
    readonly options?: (...args: Args) => Options;
    readonly promise?: never;
  },
): Definition<Args, Service, DefaultFace<Service>>;
export function defineExtension<
  Needs extends Requirements,
  Args extends readonly unknown[],
  Options,
  Service,
  Face,
>(
  spec: ExtensionSpec<Options | undefined, Needs, Service> & {
    readonly options?: (...args: Args) => Options;
    readonly promise?: (
      service: Service,
      bridge: PromiseProjection,
    ) => Face & NoInfer<Settled<Face>>;
  },
): Definition<Args, Service, Face | Service> {
  const project = spec.promise;
  return selectExtension(spec, "native", (...args: Args) => {
    const options = spec.options?.(...args);
    return (lake, requires) =>
      Effect.gen(function* () {
        const result = spec.activate({ ...lake, options, requires });
        const service = Effect.isEffect(result) ? yield* result : result;
        return {
          native: service,
          promise: project === undefined ? service : project(service, lake.promiseProjection),
        };
      });
  });
}

/** Both constructors select the same copy-stable registration and R1 structural binding. */
export function selectExtension<
  Needs extends Requirements,
  Mode extends ServiceMode,
  Args extends readonly unknown[],
  Service,
  Face,
>(
  spec: ExtensionSelection<Needs>,
  mode: Mode,
  configure: (
    ...args: Args
  ) => (
    lake: RegistrationLake,
    requires: Services<Needs, Mode>,
  ) => Effect.Effect<{ readonly native: Service; readonly promise: Face }, Fault, Scope.Scope>,
): Definition<Args, Service, Face> {
  const provenance = { name: spec.name, source: spec.source };
  const dependencies = new Map<string, Dependency>();
  let invalid: Fault | undefined;
  for (const [key, requirement] of Object.entries(spec.requires ?? {})) {
    const dependency = normalizeRequirement(spec.name, key, requirement);
    if (isFault(dependency)) {
      invalid = dependency;
      break;
    }
    dependencies.set(key, dependency);
  }
  const definition: Definition<Args, Service, Face> = Object.assign(select, {
    [definitionKey]: provenance,
  });
  return definition;

  function select(...args: Args): Selected<Face> {
    const activate = configure(...args);
    const legacy = selectAsLegacy<Face>(spec.name, () => registration);
    const registration: NativeRegistration = {
      definition,
      dependencies,
      invalid,
      facade: legacy.activate,
      release: legacy.release,
      activate(lake, lookup) {
        return activate(lake, resolveServices<Needs, Mode>(dependencies, lookup, mode)).pipe(
          Effect.map((offer) => ({
            ...offer,
            publish: (context: Context) => {
              legacy.publish(context, offer.promise);
            },
          })),
        );
      },
    };
    return {
      ...provenance,
      requires: [...dependencies.values()].flatMap((dependency) =>
        dependency.kind === "definition" && dependency.optional
          ? []
          : [dependencyIdentity(dependency).name],
      ),
      activate: legacy.activate,
      instance: legacy.instance,
      // Keep the definition and provenance when a lake.ts spreads a selection to wrap activate.
      [selectionKey]: registration,
    };
  }
}

export function nativeRegistration(extension: Extension): NativeRegistration | undefined {
  return hasNativeRegistration(extension) ? extension[selectionKey] : undefined;
}

export function dependencyIdentity(dependency: Dependency): Provenance {
  switch (dependency.kind) {
    case "name":
      return dependency;
    case "legacy-binding":
      return dependency.binding;
    case "definition":
      return dependency.definition[definitionKey];
  }
}

// -- Private helpers --

function hasNativeRegistration(extension: Extension): extension is Extension & {
  readonly [selectionKey]: NativeRegistration;
} {
  return Object.hasOwn(extension, selectionKey);
}

/** The dependency graph validated every target before this activation. Both the keys and
 * their value types come from that same requirements record; only the runtime view erases them. */
function resolveServices<Needs extends Requirements, Mode extends ServiceMode>(
  dependencies: ReadonlyMap<string, Dependency>,
  lookup: DependencyLookup,
  mode: Mode,
): Services<Needs, Mode>;
function resolveServices(
  dependencies: ReadonlyMap<string, Dependency>,
  lookup: DependencyLookup,
  mode: ServiceMode,
): Record<string, unknown> {
  return Object.fromEntries(
    [...dependencies].map(([key, dependency]) => [key, lookup(dependency, mode)]),
  );
}

function normalizeRequirement(name: string, key: string, requirement: unknown): Dependency | Fault {
  if (isDefinition(requirement))
    return { kind: "definition", definition: requirement, optional: false };
  if (isExtension(requirement)) {
    if (nativeRegistration(requirement) !== undefined)
      return new Fault(
        "dependency",
        `${name} requires the ${requirement.name} definition, not the selected binding`,
      );
    if (isRuntimeExtension(requirement)) return { kind: "legacy-binding", binding: requirement };
    return { kind: "name", name: requirement.name };
  }
  if (Predicate.hasProperty(requirement, "optional") && isDefinition(requirement.optional))
    return { kind: "definition", definition: requirement.optional, optional: true };
  return new Fault("dependency", `${name} requires a definition or R1 extension for '${key}'`);
}

function isRuntimeExtension(value: Extension): value is RuntimeExtension<unknown> {
  return "instance" in value && typeof value.instance === "function";
}

function isDefinition(value: unknown): value is AnyDefinition {
  return typeof value === "function" && Object.hasOwn(value, definitionKey);
}

function isExtension(value: unknown): value is Extension {
  return (
    Predicate.hasProperty(value, "name") &&
    typeof value.name === "string" &&
    Predicate.hasProperty(value, "activate") &&
    typeof value.activate === "function"
  );
}

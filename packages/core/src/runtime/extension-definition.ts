import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { activateNativeSelectionAsLegacy } from "../compat-r1.ts";
import { Fault } from "../core/json.ts";
import type { NamedQuery } from "../core/query.ts";
import type { Mutation } from "../core/store.ts";
import type { Extension } from "./context.ts";
import type { EventData, EventHandle, EventInput } from "./event-delivery.ts";
import type { OperationLake, OperationRegistrar } from "./operations.ts";
import type { ReadTx, Settled, Tx } from "./transaction.ts";

const definitionKey = Symbol.for("@botlake/core/definition/v1");
const selectionKey = Symbol.for("@botlake/core/selection/v1");

interface Provenance {
  readonly name: string;
  readonly source?: string | undefined;
}

/** Call in lake.ts to select and configure; reference the definition itself in requires. */
export interface Definition<Args extends readonly unknown[] = []> {
  (...args: Args): Selected;
  readonly [definitionKey]: Provenance;
}

type AnyDefinition = Definition<never>;
type Selected = Extension & { readonly [selectionKey]: NativeRegistration };
type LegacySelection = Extension & { readonly [selectionKey]?: never };

export interface Optional<D extends AnyDefinition> {
  readonly optional: D;
}

type Requirement = AnyDefinition | LegacySelection | Optional<AnyDefinition>;

type Lifecycle = Effect.Effect<void, Fault, Scope.Scope>;

export const storeAccess = Symbol.for("@botlake/core/store-access/v1");

interface StoreAccess {
  read<A>(this: void, body: (tx: ReadTx) => A & Settled<A>): A;
  write<A>(this: void, body: (tx: Tx) => A & Settled<A>): A;
  report(this: void, error: unknown): void;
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
export interface Lake<Options = undefined> extends NativeStore, OperationLake {
  readonly id: string;
  readonly workspace: string;
  readonly options: Options;
  onStart(work: Lifecycle): void;
  /** Revoke synchronously before drain. Do not return an Effect or a promise. */
  onStopping(revoke: () => undefined): void;
}

export type Dependency =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "legacy-binding"; readonly binding: Extension }
  | { readonly kind: "definition"; readonly definition: AnyDefinition; readonly optional: boolean };

export interface NativeRegistration {
  readonly definition: AnyDefinition;
  readonly dependencies: readonly Dependency[];
  activate(lake: RegistrationLake): Lifecycle;
}

export function optional<D extends AnyDefinition>(definition: D): Optional<D> {
  return { optional: definition };
}

export type RegistrationLake = Omit<Lake<unknown>, "options"> & OperationRegistrar & StoreLake;

export interface ExtensionSelection {
  readonly name: string;
  readonly source?: string;
  readonly requires?: Readonly<Record<string, Requirement>>;
}

interface ExtensionSpec<Options> extends ExtensionSelection {
  readonly activate: (lake: Lake<Options>) => void | Lifecycle;
}

export function defineExtension(spec: ExtensionSpec<undefined> & { options?: never }): Definition;
export function defineExtension<Args extends readonly unknown[], Options>(
  spec: ExtensionSpec<Options> & { readonly options: (...args: Args) => Options },
): Definition<Args>;
export function defineExtension<Args extends readonly unknown[], Options>(
  spec: ExtensionSpec<Options | undefined> & { readonly options?: (...args: Args) => Options },
): Definition<Args> {
  return selectExtension(spec, (...args: Args) => {
    const options = spec.options?.(...args);
    return (lake) => Effect.suspend(() => spec.activate({ ...lake, options }) ?? Effect.void);
  });
}

/** Both constructors select the same copy-stable registration and R1 structural binding. */
export function selectExtension<Args extends readonly unknown[]>(
  spec: ExtensionSelection,
  configure: (...args: Args) => NativeRegistration["activate"],
): Definition<Args> {
  const provenance = { name: spec.name, source: spec.source };
  const dependencies = Object.values(spec.requires ?? {}).map((requirement) =>
    normalizeRequirement(requirement),
  );
  const definition: Definition<Args> = Object.assign(select, {
    [definitionKey]: provenance,
  });
  return definition;

  function select(...args: Args): Selected {
    const registration: NativeRegistration = {
      definition,
      dependencies,
      activate: configure(...args),
    };
    const selected = {
      ...provenance,
      requires: dependencies.flatMap((dependency) =>
        dependency.kind === "definition" && dependency.optional
          ? []
          : [dependencyIdentity(dependency).name],
      ),
      activate: activateNativeSelectionAsLegacy,
      [selectionKey]: registration,
    };
    // A wrapper is not the selected binding, even if it copies its public properties.
    return Object.defineProperty(selected, selectionKey, { enumerable: false });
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

function normalizeRequirement(requirement: Requirement): Dependency {
  if (typeof requirement === "function")
    return { kind: "definition", definition: requirement, optional: false };
  if ("optional" in requirement)
    return { kind: "definition", definition: requirement.optional, optional: true };
  if (nativeRegistration(requirement) !== undefined)
    throw new Fault(
      "dependency",
      `Require the ${requirement.name} definition, not the selected binding`,
    );
  if ("instance" in requirement && typeof requirement.instance === "function")
    return { kind: "legacy-binding", binding: requirement };
  return { kind: "name", name: requirement.name };
}

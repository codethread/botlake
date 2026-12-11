import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { activateNativeSelectionAsLegacy } from "../compat-r1.ts";
import { Fault } from "../core/json.ts";
import type { Extension } from "./context.ts";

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

/** The extension's handle during registration. Data work belongs in onStart. */
export interface Lake<Options = undefined> {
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
  activate(lake: Omit<Lake<unknown>, "options">): Lifecycle;
}

export function optional<D extends AnyDefinition>(definition: D): Optional<D> {
  return { optional: definition };
}

interface ExtensionSpec<Options> {
  readonly name: string;
  readonly source?: string;
  readonly requires?: Readonly<Record<string, Requirement>>;
  readonly activate: (lake: Lake<Options>) => void | Lifecycle;
}

export function defineExtension(spec: ExtensionSpec<undefined> & { options?: never }): Definition;
export function defineExtension<Args extends readonly unknown[], Options>(
  spec: ExtensionSpec<Options> & { readonly options: (...args: Args) => Options },
): Definition<Args>;
export function defineExtension<Args extends readonly unknown[], Options>(
  spec: ExtensionSpec<Options | undefined> & { readonly options?: (...args: Args) => Options },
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
    const options = spec.options?.(...args);
    const registration: NativeRegistration = {
      definition,
      dependencies,
      activate(lake) {
        return Effect.suspend(() => spec.activate({ ...lake, options }) ?? Effect.void);
      },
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

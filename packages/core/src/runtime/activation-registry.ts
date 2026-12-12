import { DepGraph, DepGraphCycleError } from "dependency-graph";
import * as Effect from "effect/Effect";

import { Fault } from "../core/json.ts";
import type { Extension } from "./context.ts";
import {
  dependencyIdentity,
  nativeRegistration,
  type Dependency,
  type NativeRegistration,
} from "./extension-definition.ts";
import { copyMismatch, type BindingOrigins } from "./workspace-config.ts";

interface Selected {
  readonly binding: Extension;
  readonly native: NativeRegistration | undefined;
}

/** Validate the whole selection before any author code is called. */
export const orderExtensions = Effect.fnUntraced(function* (
  extensions: readonly Extension[],
  origins: BindingOrigins | undefined,
) {
  const selected = new DepGraph<Selected>();
  for (const binding of extensions) {
    if (selected.hasNode(binding.name))
      return yield* new Fault("collision", `Duplicate extension: ${binding.name}`);
    selected.addNode(binding.name, { binding, native: nativeRegistration(binding) });
  }
  for (const { name } of extensions) {
    const { binding, native } = selected.getNodeData(name);
    if (native?.invalid !== undefined) return yield* native.invalid;
    const dependencies = native?.dependencies.values() ?? binding.requires?.map(byName) ?? [];
    for (const dependency of dependencies) {
      const expected = dependencyIdentity(dependency);
      if (!selected.hasNode(expected.name)) {
        if (dependency.kind === "definition" && dependency.optional) continue;
        return yield* new Fault(
          "dependency",
          `${name} requires explicitly selected ${expected.name}`,
        );
      }
      const target = selected.getNodeData(expected.name);
      if (
        (dependency.kind === "definition" && target.native?.definition !== dependency.definition) ||
        (dependency.kind === "legacy-binding" && target.binding !== dependency.binding)
      ) {
        return yield* new Fault(
          "dependency",
          copyMismatch(binding, target.binding, expected, origins),
        );
      }
      selected.addDependency(name, expected.name);
    }
  }

  const order = yield* Effect.try({
    try: () => selected.overallOrder(),
    catch(error) {
      if (!(error instanceof DepGraphCycleError)) throw error;
      return new Fault("dependency", `Extension dependency cycle: ${error.cyclePath.join(" -> ")}`);
    },
  });
  return order.map((name) => selected.getNodeData(name));
});

// -- Private helpers --

function byName(name: string): Dependency {
  return { kind: "name", name };
}

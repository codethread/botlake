import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { Extension } from "./context.ts";
import { runLakeEffect } from "./effect-bridge.ts";

export const lakeWireVersion = 1;

const semanticVersion = Schema.String.check(
  Schema.isPattern(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u,
    { title: "Expected a semantic version" },
  ),
);

export const coreVersion = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ version: semanticVersion })),
)(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const optionalName = Schema.optional(
  Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/u)),
);
const legacyConfig = Schema.Struct({
  name: optionalName,
  extensions: Schema.mutable(Schema.Array(Schema.String.check(Schema.isMinLength(1)))).pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => [])),
  ),
});
const packageMetadata = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
});

const extensionInfo = Schema.Struct({
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  specifier: Schema.NullOr(Schema.String),
  module: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  packageJson: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  readme: Schema.NullOr(Schema.String),
});

const workspaceInfo = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  configPath: Schema.String,
  packageJson: Schema.String,
  coreVersion: semanticVersion,
  lakeWireVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  extensions: Schema.mutable(Schema.Array(extensionInfo)),
});

export const parseWorkspaceInfo = Schema.decodeUnknownSync(workspaceInfo);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type ExtensionInfo = Mutable<typeof extensionInfo.Type>;
export type WorkspaceConfig = Mutable<typeof legacyConfig.Type>;
export type WorkspaceInfo = Mutable<Omit<typeof workspaceInfo.Type, "extensions">> & {
  extensions: ExtensionInfo[];
};

export interface LakeDefinition {
  readonly name?: string;
  readonly extensions: readonly Extension[];
}

interface LakeConfig {
  readonly name: string;
  readonly extensions: Extension[];
}

const extensionShape = Schema.Struct({
  name: Schema.String,
  source: Schema.optional(
    Schema.String.check(
      Schema.makeFilter(
        (source) =>
          (URL.canParse(source) && new URL(source).protocol === "file:") || "Expected a file URL",
      ),
    ),
  ),
  requires: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  activate: Schema.declare((value): value is Extension["activate"] => Predicate.isFunction(value)),
});
// Validate the ABI shape, but retain the actual value (including non-enumerable binding metadata).
const isExtensionShape = Schema.is(extensionShape);
const extension = Schema.declare((value): value is Extension => isExtensionShape(value), {
  identifier: "Extension",
});
const lakeDefinition = Schema.Struct({
  name: optionalName,
  extensions: Schema.mutable(Schema.Array(extension)),
});

export function createLake(definition: LakeDefinition): LakeDefinition {
  return Object.freeze({ ...definition, extensions: Object.freeze([...definition.extensions]) });
}

export function loadLakeConfig(
  workspace: string,
): Promise<{ config: LakeConfig; info: WorkspaceInfo }> {
  return runLakeEffect(readLakeDefinition(workspace));
}

export function loadWorkspace(
  path: string,
): Promise<{ config: WorkspaceConfig; extensions: Extension[]; info: WorkspaceInfo }> {
  return runLakeEffect(readWorkspace(path));
}

// -- Private helpers --

const readLakeDefinition = Effect.fnUntraced(function* (workspace: string) {
  const path = resolve(workspace);
  const configPath = join(path, ".botlake/lake.ts");
  const packageJson = join(path, ".botlake/package.json");
  const url = `${pathToFileURL(configPath).href}?generation=${crypto.randomUUID()}`;
  const mod = yield* importModule(url);
  const { lake } = yield* Schema.decodeUnknownEffect(Schema.Struct({ lake: Schema.Unknown }))(mod);
  const definition = yield* Schema.decodeUnknownEffect(lakeDefinition, {
    onExcessProperty: "error",
  })(lake);
  const name = definition.name ?? basename(path);
  const info: WorkspaceInfo = {
    path,
    name,
    configPath,
    packageJson,
    coreVersion,
    lakeWireVersion,
    extensions: [],
  };
  for (const binding of definition.extensions)
    info.extensions.push(yield* infoFor(binding, null, null));
  return { config: { name, extensions: definition.extensions }, info };
});

const readWorkspace = Effect.fnUntraced(function* (directory: string) {
  const path = resolve(directory);
  const packageJson = join(path, ".botlake/package.json");
  const { botlake } = yield* readJson(packageJson, Schema.Struct({ botlake: Schema.Unknown }));
  const config = yield* Schema.decodeUnknownEffect(legacyConfig, { onExcessProperty: "error" })(
    botlake,
  );
  const name = config.name ?? basename(path);
  const info: WorkspaceInfo = {
    path,
    name,
    configPath: packageJson,
    packageJson,
    coreVersion,
    lakeWireVersion,
    extensions: [],
  };
  const extensions: Extension[] = [];
  for (const specifier of config.extensions) {
    const location =
      isAbsolute(specifier) || specifier.startsWith(".")
        ? resolve(path, specifier)
        : Bun.resolveSync(specifier, join(path, ".botlake"));
    const mod = yield* importModule(pathToFileURL(location).href);
    const parsed = yield* Schema.decodeUnknownEffect(Schema.Struct({ default: extension }))(mod);
    extensions.push(parsed.default);
    info.extensions.push(yield* infoFor(parsed.default, specifier, location));
  }
  return { config, extensions, info };
});

const infoFor = Effect.fnUntraced(function* (
  binding: Extension,
  specifier: string | null,
  module: string | null,
) {
  const source = binding.source === undefined ? module : fileURLToPath(binding.source);
  const metadata = source === null ? noPackage : yield* sourcePackage(source);
  return { name: binding.name, specifier, module, source, ...metadata };
});

const noPackage = { packageJson: null, version: null, readme: null, description: null } as const;

const sourcePackage = Effect.fnUntraced(function* (source: string) {
  let directory = dirname(source);
  while (true) {
    const packageJson = join(directory, "package.json");
    if (statSync(packageJson, { throwIfNoEntry: false }) !== undefined) {
      const metadata = yield* readJson(packageJson, packageMetadata);
      const readme = join(directory, "README.md");
      return {
        packageJson,
        version: metadata.version ?? null,
        description: metadata.description ?? null,
        readme: statSync(readme, { throwIfNoEntry: false }) === undefined ? null : readme,
      };
    }
    const parent = dirname(directory);
    if (parent === directory) return noPackage;
    directory = parent;
  }
});

function importModule(url: string) {
  // Bun's module loader cannot abort evaluation. Import only inert configuration.
  return Effect.tryPromise<unknown>((_signal) => import(url));
}

function readJson<S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) {
  return Effect.tryPromise((signal) => readFile(path, { encoding: "utf8", signal })).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
  );
}

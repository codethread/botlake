import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  name: Schema.optionalKey(Schema.String),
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

const originKey = Symbol("configured extension origins");
interface ModuleOrigin {
  readonly importer: string;
  readonly source: string;
  readonly packageName: string | undefined;
  readonly packageJson: string | null;
}

export type BindingOrigins = ReadonlyMap<Extension, ModuleOrigin>;

export function bindingOrigins(extensions: readonly Extension[]): BindingOrigins | undefined {
  return hasOrigins(extensions) ? extensions[originKey] : undefined;
}

export function copyMismatch(
  consumer: Extension,
  selected: Extension,
  expected: { readonly name: string; readonly source?: string | undefined },
  origins: BindingOrigins | undefined,
): string {
  const target = origins?.get(selected);
  const importedBy = origins?.get(consumer);
  const consumerPath = importedBy?.importer ?? consumer.source;
  const importer =
    consumerPath === undefined ? consumer.name : `${consumer.name} (${consumerPath})`;
  if (target !== undefined && importedBy !== undefined) {
    const entry = selectedEntry(target);
    const resolved =
      target.packageName === undefined
        ? undefined
        : resolveInstalled(target.packageName, importedBy.importer);
    const requested =
      resolved === undefined || resolved === entry
        ? (expected.source ?? `a different copy of ${target.packageName ?? expected.name}`)
        : resolved;
    const defined = entry === target.source ? "" : ` (defined at ${target.source})`;
    const configured =
      target.importer === entry || target.importer === target.source
        ? ""
        : ` via ${target.importer}`;
    return `${importer} requires ${requested}; selected ${expected.name} from ${entry}${defined}${configured}`;
  }
  const selectedPath =
    target === undefined ? (selected.source ?? "an unknown source") : selectedEntry(target);
  const expectedPath =
    expected.source ?? `a different copy of ${target?.packageName ?? expected.name}`;
  return `${importer} requires the exact ${expected.name} binding from ${expectedPath}; selected binding is from ${selectedPath}`;
}

function selectedEntry(origin: ModuleOrigin): string {
  if (origin.packageName === undefined || origin.packageJson === null) return origin.source;
  const entry = resolveInstalled(origin.packageName, origin.packageJson);
  if (entry === undefined) return origin.source;
  // A package without self-exports could resolve to a different installation above it.
  const within = relative(dirname(origin.packageJson), entry);
  return within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
    ? origin.source
    : entry;
}

function hasOrigins(extensions: readonly Extension[]): extensions is readonly Extension[] & {
  readonly [originKey]: BindingOrigins;
} {
  return Object.hasOwn(extensions, originKey);
}

function resolveInstalled(packageName: string, importer: string): string | undefined {
  try {
    return Bun.resolveSync(packageName, dirname(importer));
  } catch (error) {
    // A valid package can expose only subpaths. In that case keep the known defining source.
    if (
      Predicate.hasProperty(error, "code") &&
      (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND")
    )
      return;
    throw error;
  }
}

export interface LakeDefinition {
  readonly name?: string;
  readonly extensions: readonly Extension[];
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

export function loadWorkspace(
  path: string,
): Promise<{ config: WorkspaceConfig; extensions: Extension[]; info: WorkspaceInfo }> {
  return runLakeEffect(readWorkspace(path));
}

// -- Private helpers --

export const readLakeDefinition = Effect.fnUntraced(function* (workspace: string) {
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
  const extensions = [...definition.extensions];
  const origins = new Map<Extension, ModuleOrigin>();
  for (const binding of extensions) {
    const details = yield* infoFor(binding, null, null);
    info.extensions.push(details.info);
    if (details.info.source !== null) {
      const { source, packageJson: manifest } = details.info;
      origins.set(binding, {
        importer: source,
        source,
        packageJson: manifest,
        packageName: details.packageName,
      });
    }
  }
  Object.defineProperty(extensions, originKey, { value: origins });
  return { config: { name, extensions }, info };
});

export const readWorkspace = Effect.fnUntraced(function* (directory: string) {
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
  const origins = new Map<Extension, ModuleOrigin>();
  for (const specifier of config.extensions) {
    const location =
      isAbsolute(specifier) || specifier.startsWith(".")
        ? resolve(path, specifier)
        : Bun.resolveSync(specifier, join(path, ".botlake"));
    const mod = yield* importModule(pathToFileURL(location).href);
    const parsed = yield* Schema.decodeUnknownEffect(Schema.Struct({ default: extension }))(mod);
    extensions.push(parsed.default);
    const details = yield* infoFor(parsed.default, specifier, location);
    info.extensions.push(details.info);
    origins.set(parsed.default, {
      importer: location,
      source: details.info.source,
      packageJson: details.info.packageJson,
      packageName: details.packageName,
    });
  }
  Object.defineProperty(extensions, originKey, { value: origins });
  return { config, extensions, info };
});

const infoFor = Effect.fnUntraced(function* <Module extends string | null>(
  binding: Extension,
  specifier: string | null,
  module: Module,
) {
  const source = binding.source === undefined ? module : fileURLToPath(binding.source);
  const { packageName, ...metadata } = source === null ? noPackage : yield* sourcePackage(source);
  return { info: { name: binding.name, specifier, module, source, ...metadata }, packageName };
});

const noPackage = {
  packageName: undefined,
  packageJson: null,
  version: null,
  readme: null,
  description: null,
} as const;

const sourcePackage = Effect.fnUntraced(function* (source: string) {
  let directory = dirname(source);
  while (true) {
    const packageJson = join(directory, "package.json");
    if (statSync(packageJson, { throwIfNoEntry: false }) !== undefined) {
      const metadata = yield* readJson(packageJson, packageMetadata);
      const readme = join(directory, "README.md");
      return {
        packageName: metadata.name,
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

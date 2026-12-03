import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";

import { sourcePackage, type WorkspaceInfo } from "./config.ts";
import type { Extension } from "./context.ts";
import { coreVersion, lakeWireVersion } from "./version.ts";

export interface LakeDefinition {
  readonly name?: string;
  readonly extensions: readonly Extension[];
}

export interface LakeConfig {
  readonly name: string;
  readonly extensions: Extension[];
}

const definitionSchema = z.compile(
  z.strictObject({
    name: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/u)
      .optional(),
    extensions: z.array(
      z.object({
        name: z.string(),
        source: z.url({ protocol: /^file$/u }).optional(),
        requires: z.array(z.string()).optional(),
        activate: z.custom<Extension["activate"]>((value) => typeof value === "function"),
      }),
    ),
  }),
);

export function createLake(definition: LakeDefinition): LakeDefinition {
  return Object.freeze({ ...definition, extensions: Object.freeze([...definition.extensions]) });
}

export async function loadLakeConfig(workspace: string): Promise<{
  config: LakeConfig;
  info: WorkspaceInfo;
}> {
  const root = resolve(workspace);
  const configPath = join(root, ".botlake/lake.ts");
  const module: unknown = await import(
    `${pathToFileURL(configPath).href}?generation=${crypto.randomUUID()}`
  );
  const parsedModule = z.object({ lake: z.unknown() }).parse(module);
  const definition = definitionSchema.parse(parsedModule.lake);
  const packageJson = join(root, ".botlake/package.json");
  const extensions = definition.extensions.map((extension) => ({
    ...extension,
    requires: extension.requires ?? [],
  }));
  const info: WorkspaceInfo = {
    path: root,
    name: definition.name ?? basename(root),
    configPath,
    packageJson,
    coreVersion,
    lakeWireVersion,
    extensions: [],
  };

  for (const extension of extensions) {
    const source = extension.source === undefined ? null : fileURLToPath(extension.source);
    info.extensions.push({
      name: extension.name,
      specifier: null,
      module: null,
      source,
      ...(source === null
        ? { packageJson: null, version: null, readme: null, description: null }
        : await sourcePackage(source)),
    });
  }

  return {
    config: {
      name: info.name,
      extensions,
    },
    info,
  };
}

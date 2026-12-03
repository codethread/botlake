/**
 * The harness plugin set: the entries of .agents/plugins/marketplace.json, released in lockstep
 * under one plugins-vX.Y.Z tag. The Paseo plugins are not in it: Paseo installs them from a
 * checkout with workspace dependencies, they carry no version, and scripts/plugins.ts does not build them.
 */
import { z } from "zod";

export const marketplacePath = ".agents/plugins/marketplace.json";
export const marketplaceSchema = z.object({
  plugins: z.array(z.object({ name: z.string(), source: z.object({ path: z.string() }) }).loose()),
});
const versioned = z.object({ version: z.string() }).loose();
const manifests = ["package.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];

/** Every version-carrying manifest of the set, by repository path, with its version. */
export async function pluginVersions(
  read: (path: string) => Promise<string>,
): Promise<Map<string, string>> {
  const { plugins } = marketplaceSchema.parse(JSON.parse(await read(marketplacePath)));
  const versions = new Map<string, string>();
  for (const plugin of plugins)
    for (const file of manifests) {
      const path = `${plugin.source.path.replace(/^\.\//u, "")}/${file}`;
      versions.set(path, versioned.parse(JSON.parse(await read(path))).version);
    }
  return versions;
}

/** The set's one version, or null when manifests disagree. */
export function lockstep(versions: Map<string, string>): string | null {
  const distinct = new Set(versions.values());
  const [only] = distinct;
  return distinct.size === 1 && only !== undefined ? only : null;
}

export function describe(versions: Map<string, string>): string {
  return [...versions].map(([path, version]) => `${path} ${version}`).join(", ");
}

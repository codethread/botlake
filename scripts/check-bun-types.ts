/**
 * Fails when any resolved `@types/bun` differs from the Bun runtime pinned in mise.toml, so the
 * types cannot disagree with the runtime. A workspace can resolve its own copy, which `bun.lock`
 * records as a nested `<workspace>/@types/bun` entry, so every entry is checked.
 * `bun scripts/check-bun-types.ts [root]` reads `mise.toml` and `bun.lock` under `root`
 * (default: the repository).
 */
import { join } from "node:path";

import { z } from "zod";

const miseSchema = z.object({ tools: z.object({ bun: z.string() }) });
const lockSchema = z.object({
  packages: z.record(z.string(), z.tuple([z.string()]).rest(z.unknown())),
});

const root = Bun.argv[2] ?? join(import.meta.dirname, "..");
const pinned = miseSchema.parse(Bun.TOML.parse(await Bun.file(join(root, "mise.toml")).text()))
  .tools.bun;
const lock = lockSchema.parse(Bun.JSONC.parse(await Bun.file(join(root, "bun.lock")).text()));

const resolved = Object.entries(lock.packages)
  .filter(([key]) => key === "@types/bun" || key.endsWith("/@types/bun"))
  .map(([key, [ident]]) => ({ key, version: ident.slice("@types/bun@".length) }));
if (resolved.length === 0) throw new Error("bun.lock resolves no @types/bun.");

const drifted = resolved.filter(({ version }) => version !== pinned);
if (drifted.length > 0) {
  for (const { key, version } of drifted)
    console.error(`${key} resolves to ${version} but mise.toml pins bun ${pinned}.`);
  console.error(
    `Set every @types/bun entry in package.json and cli/botlake/package.json to ${pinned} and run bun install.`,
  );
  process.exit(1);
}
console.log(`@types/bun ${pinned} matches the bun pin in mise.toml (${resolved.length} resolved).`);

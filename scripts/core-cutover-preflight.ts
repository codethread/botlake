// Run this script from the source checkout with the target workspace path.
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const target = process.argv[2];
if (target === undefined)
  throw new Error("Usage: bun --no-install core-cutover-preflight.ts WORKSPACE");
const workspace = await realpath(target);
const configDir = join(workspace, ".botlake");
const expected = await realpath(new URL("../packages/core", import.meta.url));
// The target declares a direct link to this source install. Check it separately from launch lookup.
const core = await realpath(join(configDir, "node_modules/@botlake/core"));
if (core !== expected) throw new Error(`Core is installed from ${core}; expected ${expected}`);

// Mirror cli/botlake/src/domain/lake/workspace.ts and adapters/filesystem.ts (used by
// adapters/lake-run.ts). The supervisor checks these files, not Core's package exports.
const entry = "node_modules/@botlake/core/src/runtime/runner.ts";
const runner = await realpath(join(configDir, entry)).catch((cause: unknown) => {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
    return realpath(join(workspace, entry));
  throw cause;
});
if (!runner.startsWith(core + "/")) throw new Error(`Core runner ${runner} is not from ${core}`);
if (!(await stat(runner)).isFile()) throw new Error(`Core runner is not a file: ${runner}`);
await import(pathToFileURL(join(configDir, "lake.ts")).href);
console.log(runner);

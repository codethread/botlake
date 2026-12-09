/** Rules about a workspace that the supervisor and the admin commands share. */
import { join } from "node:path";

const workspaceName = /^[a-zA-Z][a-zA-Z0-9_-]*$/u;

/** A published workspace name: a letter, then letters, digits, underscores or hyphens. */
export function isWorkspaceName(name: string): boolean {
  return workspaceName.test(name);
}

/**
 * Where a lake runtime script may be, in lookup order: Core installed in the lake package, then
 * hoisted to its root workspace. The first that exists wins.
 */
export function runtimeScriptCandidates(workspace: string, entry: string): readonly string[] {
  return [join(workspace, ".botlake"), workspace].map((base) =>
    join(base, "node_modules", "@botlake", "core", "src", "runtime", `${entry}.ts`),
  );
}

/** Go's error when no candidate exists. */
export function runtimeScriptUnavailable(entry: string): string {
  return `lake ${entry} is unavailable from the workspace install: install @botlake/core in .botlake or the workspace root`;
}

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { bun, record, run } from "./shell.ts";

/** The public npm runtime set; scripts/verify-release.ts asserts each entry's manifest and archive. */
export const registry = "https://registry.npmjs.org";

export const publicPackages = [
  { directory: "packages/core", assets: ["src", "README.md", "LICENSE", "NOTICE"] },
  { directory: "packages/native-session", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/batteries", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/cron", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/ct-config", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/diary", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/flags", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/identity", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/lease", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail-agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/mail-identity", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/references", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work-agents", assets: ["src", "README.md", "LICENSE"] },
  { directory: "extensions/work-auto-bot", assets: ["src", "README.md", "LICENSE"] },
  {
    directory: "extensions/workflow",
    assets: ["src", "examples", "README.md", "LICENSE"],
  },
] as const;

export function archiveName(name: string, version: string): string {
  return `${name.replace(/^@/u, "").replaceAll("/", "-")}-${version}.tgz`;
}

export async function packumentOf(name: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${registry}/${encodeURIComponent(name)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Registry lookup for ${name} failed: ${response.status}`);
  return record(await response.json());
}

export async function publicNames(root: string): Promise<string[]> {
  return Promise.all(
    publicPackages.map(async ({ directory }) => {
      const { name } = record(
        JSON.parse(await readFile(join(root, directory, "package.json"), "utf8")),
      );
      if (typeof name !== "string") throw new TypeError(`${directory} has no package name`);
      return name;
    }),
  );
}

export async function manifestVersions(root: string): Promise<string[]> {
  return Promise.all(
    publicPackages.map(async ({ directory }) =>
      String(
        record(JSON.parse(await readFile(join(root, directory, "package.json"), "utf8")))[
          "version"
        ],
      ),
    ),
  );
}

/** What the newest changelog heading names: a version, or "Unreleased". */
export function firstHeading(changelog: string): string | undefined {
  return /^## (\S+)/mu.exec(changelog)?.[1];
}

/** The text under a leading ## Unreleased heading, or "" when there is nothing to release. */
export function unreleasedEntry(changelog: string): string {
  const [, newest = ""] = changelog.split(/^(?=## )/mu);
  return newest.startsWith("## Unreleased\n") ? newest.slice("## Unreleased\n".length).trim() : "";
}

export async function packTree(tree: string, destination: string): Promise<void> {
  for (const { directory } of publicPackages)
    run(
      [bun, "pm", "pack", "--destination", destination, "--ignore-scripts"],
      join(tree, directory),
    );
}

export async function integrity(path: string): Promise<string> {
  return `sha512-${createHash("sha512")
    .update(await readFile(path))
    .digest("base64")}`;
}

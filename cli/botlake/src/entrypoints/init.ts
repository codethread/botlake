import { constants, writeFile } from "node:fs/promises";

import { Effect, FileSystem, Path, Result } from "effect";

import { CommandPath } from "../adapters/filesystem.ts";
import { concat, encodeLine, encodeValue } from "../domain/wire/frames.ts";
import { decodeString, isNull, isString, scan, slice } from "../domain/wire/raw-json.ts";
import { WorkspacePaths } from "../ports/workspace-paths.ts";
import { callerEnv } from "./config.ts";
import type { RunFileEffect } from "./file-services.ts";
import { indentJSON } from "./output.ts";
import { callerCwd, selectWorkspace } from "./workspace.ts";

const core = "@botlake/core";
const batteries = "@botlake/extension-batteries";
const coreArchive =
  "https://raw.githubusercontent.com/codethread/botlake/fd8044ef4d340b50d02120eff285136b5aea6ced/vendor/botlake-cutover/botlake-core-0.2.0.tgz";
const bunfig = `[install]
linker = "isolated"
minimumReleaseAge = 604800 # 7 days
minimumReleaseAgeExcludes = [
  "${core}",
  "${batteries}",
]
`;
const installCommand = "bun install --frozen-lockfile";

export async function initWorkspace(
  run: RunFileEffect,
  values: {
    readonly workspace: string | undefined;
    readonly name: string | undefined;
  },
): Promise<void> {
  const { canonical } = await run(WorkspacePaths);
  const files = await run(FileSystem.FileSystem);
  const { basename, join } = await run(Path.Path);
  const workspace = await run(canonical(selectWorkspace(values.workspace), callerCwd()));
  const exists = (path: string) =>
    run(
      files.stat(path).pipe(
        Effect.as(true),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      ),
    );
  const readOptional = (path: string) =>
    run(
      files
        .readFile(path)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null))),
    );
  const lock = await exists(join(workspace, "bun.lock"));
  const rootBunfig = await exists(join(workspace, "bunfig.toml"));
  process.stderr.write(`${bunGuidance(lock, rootBunfig)}\n`);

  const config = join(workspace, ".botlake");
  const packageFile = join(config, "package.json");
  const raw = await readOptional(packageFile);
  const manifest =
    raw === null
      ? new Map(Object.entries({ private: encodeValue(true), type: encodeValue("module") }))
      : new Map(readObject(raw, ".botlake/package.json"));

  const lakeFile = join(config, "lake.ts");
  const explicitName = values.name ?? "";
  const last = basename(workspace);
  const base = last === "" ? workspace : last;
  if (await exists(lakeFile)) {
    if (explicitName !== "") {
      throw new Error("workspace already exists; edit .botlake/lake.ts to change its name");
    }
    process.stdout.write(encodeLine({ created: false, name: base, workspace }));
    return;
  }

  const name = explicitName === "" ? base : explicitName;
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(name)) {
    throw new Error(
      "invalid workspace name; pass --name starting with a letter, followed by letters, digits, underscores or hyphens",
    );
  }

  addDependencies(manifest);
  await run(files.makeDirectory(config, { recursive: true, mode: 0o755 }));
  const ignore = join(config, ".gitignore");
  await run(
    files.writeFile(ignore, updateIgnore((await readOptional(ignore)) ?? new Uint8Array()), {
      mode: 0o644,
    }),
  );
  await run(
    files
      .writeFileString(join(config, "bunfig.toml"), bunfig, { flag: "wx", mode: 0o644 })
      .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void)),
  );
  const content = formatManifest(manifest);
  if (raw === null) {
    await run(files.writeFileString(packageFile, content, { flag: "wx", mode: 0o644 }));
  } else {
    // Rewriting an existing manifest must not create it if it vanished since the read.
    await writeFile(packageFile, content, { flag: constants.O_WRONLY | constants.O_TRUNC });
  }

  const nameField = explicitName === "" ? "" : ` name: ${JSON.stringify(name)},`;
  const lakeSource = `import { createLake } from "${core}";
import { batteries } from "${batteries}";

export const lake = createLake({${nameField} extensions: [batteries()] });
`;
  await run(files.writeFileString(lakeFile, lakeSource, { mode: 0o644 }));
  if (!lock) await install(run, config);
  process.stdout.write(encodeLine({ created: true, name, workspace }));
}

function bunGuidance(lock: boolean, rootBunfig: boolean): string {
  if (lock) {
    const found = rootBunfig ? "Root bun.lock and bunfig.toml found." : "Root bun.lock found.";
    const policy = rootBunfig
      ? "Extend the root bunfig.toml install policy as needed."
      : "No root bunfig.toml found; consider adding one to configure repository-wide installs.";
    return `${found} Skipping installation: run ${installCommand} in .botlake yourself, or add .botlake to the root package.json workspaces and run bun install from the root. ${policy}`;
  }
  return rootBunfig
    ? "No root bun.lock found; root bunfig.toml found. Extend its install policy as needed."
    : "No root bun.lock and no root bunfig.toml found.";
}

function readObject(raw: Uint8Array, label: string): [string, Uint8Array][] {
  const result = scan(raw, "all");
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  const { members } = result.success;
  if (members === undefined) throw new Error(`${label} must be an object`);
  return members.map((member) => [member.name, slice(raw, member.value)]);
}

function addDependencies(manifest: Map<string, Uint8Array>): void {
  const raw = manifest.get("dependencies");
  const dependencies = new Map<string, string>();
  if (raw !== undefined) {
    for (const [key, value] of readObject(raw, "package dependencies")) {
      const span = { start: 0, end: value.length };
      if (isNull(value, span)) dependencies.set(key, "");
      else if (isString(value, span)) dependencies.set(key, decodeString(value, span));
      else throw new Error(`package dependency ${JSON.stringify(key)} must be a string`);
    }
  }
  if (!dependencies.has(core)) {
    dependencies.set(core, coreArchive);
    const rawOverrides = manifest.get("overrides");
    const overrides =
      rawOverrides === undefined
        ? new Map<string, Uint8Array>()
        : new Map(readObject(rawOverrides, "package overrides"));
    if (!overrides.has(core)) overrides.set(core, encodeValue(coreArchive));
    manifest.set("overrides", manifestObject(overrides));
  }
  if (!dependencies.has(batteries)) dependencies.set(batteries, "0.2.0");
  manifest.set("dependencies", encodeValue(Object.fromEntries(dependencies)));
}

function manifestObject(entries: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const parts: (string | Uint8Array)[] = ["{"];
  for (const [name, value] of entries) {
    if (parts.length > 1) parts.push(",");
    parts.push(`${JSON.stringify(name)}:`, value);
  }
  parts.push("}");
  return concat(parts);
}

function formatManifest(manifest: Map<string, Uint8Array>): string {
  return `${indentJSON(manifestObject(manifest))}\n`;
}

function updateIgnore(bytes: Uint8Array): Buffer {
  const existing = Buffer.from(bytes);
  const lines = new Set(
    existing
      .toString()
      .split("\n")
      .map((line) => line.replaceAll(/^\p{White_Space}+|\p{White_Space}+$/gu, "")),
  );
  const patterns = ["/node_modules/", "/world.db*"].filter((pattern) => !lines.has(pattern));
  const chunks = [existing];
  if (patterns.length > 0) {
    if (existing.length > 0 && existing.at(-1) !== 0x0a) chunks.push(Buffer.from("\n"));
    chunks.push(Buffer.from(`${patterns.join("\n")}\n`));
  }
  return Buffer.concat(chunks);
}

async function install(run: RunFileEffect, cwd: string): Promise<void> {
  try {
    const find = await run(CommandPath);
    const env = callerEnv();
    const executable = await run(find("bun", env["PATH"]));
    const child = Bun.spawn([executable, "install", "--frozen-lockfile"], {
      cwd,
      env: { ...env, PWD: cwd },
      stdin: "ignore",
      stdout: process.stderr.fd,
      stderr: "inherit",
    });
    const code = await child.exited;
    if (code !== 0) {
      const signal = child.signalCode;
      if (signal === null) throw new Error(`exit status ${code}`);
      throw new Error(`signal: ${signal}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `workspace configuration created, but ${installCommand} in ${cwd} failed: ${message}; fix the install error and rerun that command in .botlake`,
      { cause: error },
    );
  }
}

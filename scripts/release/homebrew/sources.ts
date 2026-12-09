import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const target = "darwin-arm64";
export const registry = "https://registry.npmjs.org";
export const manifestName = "sources.json";
export const supervisorDir = "cli/botlake";

export function requireTarget() {
  assert.equal(`${process.platform}-${process.arch}`, target, "requires native macOS arm64");
}

export function sourceVersion(root: string): string {
  const version = readFileSync(join(root, "cli/VERSION"), "utf8").trim();
  assert.match(version, /^\d+\.\d+\.\d+$/u, "expected a stable CLI release version");
  return version;
}

export function bundleName(version: string): string {
  return `botlake-v${version}-${target}-sources`;
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readObject(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(isObject(value), `expected a JSON object in ${path}`);
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function patchInputs(root: string): [name: string, path: string][] {
  const patches = readObject(join(root, supervisorDir, "package.json"))["patchedDependencies"];
  if (patches === undefined) return [];
  assert.ok(isObject(patches), "expected a patchedDependencies object");
  return Object.entries(patches).map(([dependency, path]) => {
    // The relative layout of the tagged supervisor and its patches is part of the install.
    assert.ok(
      typeof path === "string" && /^\.\.\/\.\.\/patches\/[^/]+\.patch$/u.test(path),
      `unexpected patch path for ${dependency}`,
    );
    return [dependency, path.slice("../../".length)];
  });
}

export function inputHashes(root: string): Record<string, string> {
  const inputs = [
    "cli/Cargo.lock",
    `${supervisorDir}/bun.lock`,
    `${supervisorDir}/bunfig.toml`,
    `${supervisorDir}/package.json`,
    ...patchInputs(root).map(([, path]) => path),
  ];
  return Object.fromEntries(inputs.toSorted().map((path) => [path, sha256(join(root, path))]));
}

export function verifyBundle(bundle: string, root: string, sourceArchive?: string) {
  const manifest = readObject(join(bundle, manifestName));
  const version = sourceVersion(root);
  assert.equal(manifest["format"], 1, "unsupported sources bundle format");
  assert.equal(manifest["target"], target, "sources bundle is for the wrong target");
  assert.equal(manifest["version"], version, "sources bundle is for the wrong release");
  if (sourceArchive !== undefined) {
    assert.equal(
      manifest["sourceSha256"],
      sha256(sourceArchive),
      "sources bundle used another archive",
    );
  }
  assert.deepEqual(
    manifest["inputs"],
    inputHashes(root),
    "sources bundle inputs do not match the tag",
  );
  return version;
}

type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv };

export function run(cmd: string[], options: RunOptions = {}): string {
  const result = Bun.spawnSync(cmd, { ...options, stdout: "pipe", stderr: "inherit" });
  assert.equal(result.exitCode, 0, `${cmd.join(" ")} failed`);
  return result.stdout.toString();
}

export function unpack(archive: string, destination: string) {
  mkdirSync(destination);
  // Both the GitHub tag archive and a Brew resource have one enclosing directory.
  run(["/usr/bin/tar", "-xf", archive, "--strip-components", "1", "-C", destination]);
}

export function inTemp<T>(fn: (dir: string) => T): T {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bl-brew-")));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function cleanEnv(dir: string): NodeJS.ProcessEnv {
  const cargo = Bun.which("cargo");
  assert.ok(
    cargo !== null,
    "put the installed Rust toolchain bin directory on PATH (not mise/rustup shims)",
  );
  const env = {
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "tmp"),
    CARGO_HOME: join(dir, "cargo-home"),
    BUN_INSTALL_CACHE_DIR: join(dir, "bun-cache"),
    GIT_CONFIG_NOSYSTEM: "1",
    LC_ALL: "C",
    TZ: "UTC",
    PATH: `${dirname(process.execPath)}:${dirname(cargo)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  for (const path of [env.HOME, env.TMPDIR, env.CARGO_HOME, env.BUN_INSTALL_CACHE_DIR])
    mkdirSync(path);
  return env;
}

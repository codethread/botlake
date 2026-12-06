/** Process, git and extracted-tree helpers shared by the release scripts. */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every release script mode prints one of these and exits 0 when ok, 1 otherwise. */
export interface Verdict {
  ok: boolean;
  message: string;
  evidence?: Record<string, unknown>;
}

export function report(verdict: Verdict): never {
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.ok ? 0 : 1);
}

export const bun = process.execPath;
/** Extracted commits, reused across runs on this machine. */
export const trees = join(tmpdir(), "botlake-release");

/** Extract a commit once per machine; packing needs no install, verification and builds do. */
export async function materialize(repo: string, commit: string): Promise<string> {
  const tree = join(trees, commit);
  if (await exists(join(tree, ".extracted"))) return tree;
  await rm(tree, { recursive: true, force: true });
  await extract(repo, commit, tree);
  await writeFile(join(tree, ".extracted"), "");
  return tree;
}

export async function extract(repo: string, commit: string, tree: string): Promise<void> {
  await mkdir(tree, { recursive: true });
  const archive = Bun.spawn(["git", "archive", commit], { cwd: repo, stdout: "pipe" });
  const tar = Bun.spawn(["tar", "-x", "-C", tree], { stdin: archive.stdout });
  if ((await archive.exited) !== 0 || (await tar.exited) !== 0)
    throw new Error(`Could not extract ${commit}`);
}

export async function install(tree: string): Promise<void> {
  if (await exists(join(tree, ".installed"))) return;
  run([bun, "install", "--frozen-lockfile", "--ignore-scripts"], tree);
  // build:cli compiles the Bun supervisor, whose package has its own lockfile.
  const supervisor = join(tree, "cli/botlake");
  if (await exists(join(supervisor, "bun.lock")))
    run([bun, "install", "--frozen-lockfile", "--ignore-scripts"], supervisor);
  await writeFile(join(tree, ".installed"), "");
}

export function run(
  argv: string[],
  cwd: string,
  env: Record<string, string> = {},
  stdin?: string,
): string {
  const child = Bun.spawnSync(argv, {
    cwd,
    env: { ...environment(), ...env },
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0)
    throw new Error(`${argv.join(" ")} failed in ${cwd}: ${tail(child.stderr.toString())}`);
  return child.stdout.toString();
}

// Extracted trees carry the repository's mise.toml; trust them without recording trust globally.
export function environment(): Record<string, string | undefined> {
  return { ...process.env, MISE_TRUSTED_CONFIG_PATHS: trees };
}

export function git(args: string[], cwd: string, env?: Record<string, string>): string {
  return run(["git", ...args], cwd, env);
}

export function succeeds(args: string[], cwd: string): boolean {
  return (
    Bun.spawnSync(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore" }).exitCode === 0
  );
}

export async function exists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

export function tail(text: string): string {
  return text.trim().split("\n").slice(-12).join("\n");
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return Object.fromEntries(Object.entries(value));
}

/** Usage errors exit 2 so probes can tell them from a failed condition. */
export function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

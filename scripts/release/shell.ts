/** Process and git helpers shared by the release scripts. publish-runtime.ts needs this to import no installed package. */
import { openSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const bun = process.execPath;
/** Holds one directory per release process, named by its pid, so a later run can tell which are stale. */
export const scratchRoot = join(realpathSync(tmpdir()), "botlake-release");
export const scratch = join(scratchRoot, String(process.pid));

/** An expected stop whose message tells the caller what to do; printed without a stack. */
export class Stop extends Error {}

export function progress(message: string): void {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`);
}

/** Run a short command and return its stdout. */
export function run(argv: string[], cwd: string, stdin?: string): string {
  const child = Bun.spawnSync(argv, {
    cwd,
    env: environment(),
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0)
    throw new Stop(`${argv.join(" ")} failed in ${cwd}:\n${tail(child.stderr.toString())}`);
  return child.stdout.toString();
}

/** Run a long command with its output in a log file, shown only when it fails. */
export async function step(title: string, argv: string[], cwd: string): Promise<void> {
  await mkdir(scratch, { recursive: true });
  const log = join(scratch, `${title.toLowerCase().replaceAll(/[^a-z0-9.]+/gu, "-")}.log`);
  progress(`${title} (output: ${log})`);
  const output = openSync(log, "w");
  const child = Bun.spawn(argv, {
    cwd,
    env: environment(),
    stdio: ["ignore", output, output],
  });
  if ((await child.exited) !== 0)
    throw new Stop(`${title} failed. Full output: ${log}\n${tail(await Bun.file(log).text())}`);
}

/** Queue a heavy command behind the other agents on this machine, where qlock is installed. */
export function queued(argv: string[]): string[] {
  return Bun.which("qlock") === null
    ? argv
    : ["qlock", "exec", "--lock", "/tmp/agent-cpu.lock", "-w", "1800", "--", ...argv];
}

export function git(args: string[], cwd: string, stdin?: string): string {
  return run(["git", ...args], cwd, stdin).trimEnd();
}

export function succeeds(args: string[], cwd: string): boolean {
  return (
    Bun.spawnSync(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore" }).exitCode === 0
  );
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return Object.fromEntries(Object.entries(value));
}

export function tail(text: string): string {
  return text.trim().split("\n").slice(-12).join("\n");
}

// Private worktrees carry the repository's mise.toml; trust them without recording trust globally.
function environment(): Record<string, string | undefined> {
  return { ...process.env, MISE_TRUSTED_CONFIG_PATHS: scratchRoot };
}

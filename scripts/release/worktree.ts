/** Private worktrees: releases are built, checked and committed here, never in anyone's checkout. */
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { bun, git, record, run, scratch, scratchRoot, step, Stop } from "./shell.ts";

let count = 0;

/** Check out a commit in a detached worktree for the duration of `use`. */
export async function inWorktree<Result>(
  repo: string,
  commit: string,
  use: (tree: string) => Promise<Result>,
): Promise<Result> {
  count += 1;
  const tree = join(scratch, `tree-${count}`);
  git(["worktree", "add", "--quiet", "--detach", tree, commit], repo);
  try {
    return await use(tree);
  } finally {
    git(["worktree", "remove", "--force", tree], repo);
  }
}

/** Remove what killed or failed runs left behind; a directory is stale once its process is gone. */
export async function sweep(repo: string): Promise<void> {
  for (const name of await readdir(scratchRoot).catch(() => [])) {
    if (!/^\d+$/u.test(name) || alive(Number(name))) continue;
    await rm(join(scratchRoot, name), { recursive: true, force: true });
    for (const line of git(["worktree", "list", "--porcelain"], repo).split("\n"))
      if (line.startsWith(`worktree ${join(scratchRoot, name)}/`))
        git(["worktree", "remove", "--force", line.slice("worktree ".length)], repo);
  }
}

/** Install what building and verifying need: the workspace, and the supervisor's separate lockfile. */
export async function install(tree: string): Promise<void> {
  const argv = [bun, "install", "--frozen-lockfile", "--ignore-scripts"];
  await step("Install the workspace", argv, tree);
  await step("Install the supervisor", argv, join(tree, "cli/botlake"));
}

/** Set one version in the given manifests and the lockfile, which supplies packed dependency versions. */
export async function setVersion(tree: string, manifests: string[], version: string) {
  for (const path of manifests) {
    const manifest = record(JSON.parse(await readFile(join(tree, path), "utf8")));
    await writeFile(join(tree, path), `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  }
  run([bun, "install", "--lockfile-only", "--ignore-scripts"], tree);
}

/** Commit every change; the release runs the full checks itself, so the commit hooks add nothing. */
export function commitAll(tree: string, message: string): string {
  git(["commit", "--quiet", "--all", "--no-verify", "-m", message], tree);
  return git(["rev-parse", "HEAD"], tree);
}

/** Run every repository check on a commit, and prove they checked that commit and nothing else. */
export async function checkCommit(tree: string, commit: string, argv: string[]): Promise<void> {
  await step(`Run every check on ${commit.slice(0, 7)}`, argv, tree);
  const changed = git(["status", "--porcelain"], tree);
  if (changed !== "" || git(["rev-parse", "HEAD"], tree) !== commit)
    throw new Stop(`The checks changed the release commit's files:\n${changed}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

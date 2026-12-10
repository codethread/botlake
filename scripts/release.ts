/** `mise run release`: what is unreleased, and the one command that releases it. See usage below. */
import { rm } from "node:fs/promises";
import { join } from "node:path";

import {
  changesSince,
  close,
  closeCommand,
  isClosed,
  latest,
  observe,
  publish,
  type Origin,
  type Release,
  type Shipped,
  type Target,
} from "./release/origin.ts";
import { unreleasedEntry } from "./release/packages.ts";
import { plugins } from "./release/plugins.ts";
import { runtime } from "./release/runtime.ts";
import { git, progress, scratch, Stop, succeeds } from "./release/shell.ts";
import { inWorktree, sweep } from "./release/worktree.ts";

const usage = `Usage: mise run release                                        show what is unreleased
       mise run release <runtime|plugins> <patch|minor|major>  release it

minor  a new feature or a breaking change
patch  anything else users receive
major  ct declares 1.0, from a terminal

A release checks one commit in a private worktree, pushes it with its tag in one atomic push,
then waits until users can get it and verifies what they get. Rerunning the same command is
always safe: it finishes a release that was pushed but not verified before it starts another.`;

const cli: Shipped = {
  name: "cli",
  tagPrefix: "v",
  ships: ["cli", "scripts/build-cli.ts", "scripts/release/homebrew"],
  sourceOf: (_repo, { commit }) => commit,
};
const bumps = ["patch", "minor", "major"] as const;
type Bump = (typeof bumps)[number];
const shownCommits = 20;
const repo = join(import.meta.dirname, "..");

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Stop ? `\n${error.message}` : error);
  process.exit(1);
}

async function main([name, level, ...rest]: string[]): Promise<void> {
  if (name === undefined) {
    status();
    return;
  }
  if (name === "cli")
    throw new Stop("This command cannot release the CLIs yet. Follow docs/engdocs/cli-release.md.");
  const target = [runtime, plugins].find((item) => item.name === name);
  const bump = bumps.find((item) => item === level);
  if (target === undefined || bump === undefined || rest.length > 0) throw new Stop(usage);
  if (bump === "major") requirePerson();
  await release(target, bump);
}

function status(): void {
  const origin = observe(repo);
  for (const target of [runtime, plugins, cli]) {
    const last = latest(origin, target.tagPrefix);
    const changes = changesSince(origin, target, last);
    const pending =
      target === cli || isClosed(origin, last)
        ? ""
        : " (pushed, not verified: release again to finish it)";
    console.log(`${target.name}: last released ${last.version}${pending}`);
    if (target === runtime && changes.length > 0 && unreleasedEntry(changelog(origin)) === "")
      console.log("  CHANGELOG.md has no ## Unreleased entry; land one before releasing");
    console.log(
      changes.length === 0
        ? "  nothing to release"
        : `  unreleased commits that change what it ships (${changes.length}):`,
    );
    for (const change of changes.slice(0, shownCommits)) console.log(`    ${change}`);
    if (changes.length > shownCommits)
      console.log(`    and ${changes.length - shownCommits} older`);
  }
  console.log(`\n${usage}`);
}

async function release(target: Target, bump: Bump): Promise<void> {
  await sweep(repo);
  const origin = observe(repo);
  requireCurrentScripts(origin);
  const last = latest(origin, target.tagPrefix);
  if (!isClosed(origin, last)) {
    progress(`${last.tag} was pushed but not verified; finishing it instead of starting another`);
    await finish(target, last);
    const later = changesSince(origin, target, last).length;
    if (later > 0)
      console.log(`Not yet released: commits landed since (${later}). Rerun to release them.`);
    return;
  }
  if (changesSince(origin, target, last).length === 0)
    throw new Stop(`Nothing the ${target.name} ships has changed since ${last.tag}.`);
  const version = next(last.version, bump);
  if (bump === "major") confirm(target, version);
  progress(
    `Release ${target.name} ${version} from ${origin.main.slice(0, 7)}, after ${last.version}`,
  );
  const prepared = await inWorktree(repo, origin.main, (tree) =>
    target.prepare(tree, version, origin),
  );
  await finish(target, publish(origin, target, version, prepared));
}

/** Everything after the push. It may run any number of times; closing the release ends it. */
async function finish(target: Target, pushed: Release): Promise<void> {
  try {
    await target.verify(repo, pushed);
  } catch (error) {
    throw new Stop(`${error instanceof Error ? error.message : String(error)}

${pushed.tag} is pushed but not verified. Once the cause is fixed, rerun the same command to finish it.
If the tagged code is wrong, leave the tag alone, land a fix, and release again after giving up on this one:
  ${closeCommand(pushed)}`);
  }
  close(repo, pushed);
  await rm(scratch, { recursive: true, force: true });
  progress(`Released and verified ${target.name} ${pushed.version} (${pushed.tag})`);
}

function next(version: string, bump: Bump): string {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  switch (bump) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
  }
}

/** A guard rail against an agent declaring 1.0, not a security boundary. */
function requirePerson(): void {
  const agent = ["BL_ACTOR", "CLAUDECODE"].find((name) => process.env[name] !== undefined);
  if (agent !== undefined || !process.stdin.isTTY)
    throw new Stop(
      `Only ct can release a major version, from a terminal (${agent === undefined ? "stdin is not a TTY" : `${agent} is set`}).`,
    );
}

function confirm(target: Target, version: string): void {
  if (prompt(`Type ${version} to release ${target.name} ${version}:`) !== version)
    throw new Stop("Not confirmed, so nothing was released.");
}

/** Worktrees of this repository go stale, and an old script could release the wrong set. */
function requireCurrentScripts(origin: Origin): void {
  const own = ["scripts/release.ts", "scripts/release", ":!scripts/release/homebrew"];
  if (!succeeds(["diff", "--quiet", origin.main, "--", ...own], repo))
    throw new Stop(
      "This checkout's release scripts differ from origin/main. Run from an up-to-date checkout of main.",
    );
}

function changelog(origin: Origin): string {
  return git(["show", `${origin.main}:CHANGELOG.md`], repo);
}

/**
 * The harness plugin set: the entries of .agents/plugins/marketplace.json, released in lockstep
 * under one plugins-vX.Y.Z tag. The Paseo plugins are not in it: Paseo installs them from a
 * checkout with workspace dependencies, they carry no version, and scripts/plugins.ts does not build them.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  fetchObjects,
  observe,
  type Origin,
  type Prepared,
  type Release,
  type Target,
} from "./origin.ts";
import { packumentOf } from "./packages.ts";
import { bun, git, queued, record, scratch, step, Stop, succeeds } from "./shell.ts";
import { checkCommit, commitAll, install, inWorktree, setVersion } from "./worktree.ts";

export const marketplacePath = ".agents/plugins/marketplace.json";
export const marketplaceSchema = z.object({
  plugins: z.array(z.object({ name: z.string(), source: z.object({ path: z.string() }) }).loose()),
});
const versioned = z.object({ version: z.string() }).loose();
const manifests = ["package.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];

/** Every version-carrying manifest of the set, by repository path, with its version. */
export async function pluginVersions(
  read: (path: string) => Promise<string>,
): Promise<Map<string, string>> {
  const { plugins } = marketplaceSchema.parse(JSON.parse(await read(marketplacePath)));
  const versions = new Map<string, string>();
  for (const plugin of plugins)
    for (const file of manifests) {
      const path = `${plugin.source.path.replace(/^\.\//u, "")}/${file}`;
      versions.set(path, versioned.parse(JSON.parse(await read(path))).version);
    }
  return versions;
}

/** The set's one version, or null when manifests disagree. */
export function lockstep(versions: Map<string, string>): string | null {
  const distinct = new Set(versions.values());
  const [only] = distinct;
  return distinct.size === 1 && only !== undefined ? only : null;
}

export function describe(versions: Map<string, string>): string {
  return [...versions].map(([path, version]) => `${path} ${version}`).join(", ");
}

const branch = "refs/heads/dist-plugins";
const mailPackage = "@botlake/extension-mail";
const output = join(scratch, "plugins");

/** Users install the built marketplace from a plugins-v tag on dist-plugins, never from main. */
export const plugins: Target = {
  name: "plugins",
  tagPrefix: "plugins-v",
  // The bundles also embed the native-session source.
  ships: [
    marketplacePath,
    "plugins/identity",
    "plugins/mail",
    "packages/native-session/src",
    "scripts/plugins.ts",
  ],
  sourceOf,
  prepare,
  verify,
};

async function prepare(tree: string, version: string, origin: Origin): Promise<Prepared> {
  const minimum = minimumMail(origin.repo, origin.main);
  await requireMail(minimum);

  const versions = await pluginVersions((path) => readFile(join(tree, path), "utf8"));
  await setVersion(tree, [...versions.keys()], version);
  const source = commitAll(tree, `chore(plugins): release plugins ${version}`);
  await install(tree);
  await checkCommit(tree, source, queued(["mise", "run", "verify"]));
  const built = await build(origin.repo, tree);
  await step(
    "Smoke the build in Claude Code, Codex and Pi",
    queued([bun, "scripts/plugin-smoke.ts", output]),
    tree,
  );

  const parent = origin.refs.get(branch);
  if (parent !== undefined) fetchObjects(origin.repo, parent);
  const message = `plugins ${version}\n\n${provenance(source, minimum)}`;
  const commit = git(
    ["commit-tree", built, ...(parent === undefined ? [] : ["-p", parent]), "-m", message],
    origin.repo,
  );
  return {
    branches: [`${source}:refs/heads/main`, `${commit}:${branch}`],
    commit,
    message,
  };
}

/** Rebuild the source commit the tag names, and require the tag to hold exactly that build. */
async function verify(repo: string, release: Release): Promise<void> {
  const origin = observe(repo);
  const head = origin.refs.get(branch);
  if (head === undefined) throw new Stop("origin has no dist-plugins branch");
  fetchObjects(repo, head);
  if (!succeeds(["merge-base", "--is-ancestor", release.commit, head], repo))
    throw new Stop(`${release.tag} is not on dist-plugins`);
  const source = sourceOf(repo, release);
  if (!succeeds(["merge-base", "--is-ancestor", source, origin.main], repo))
    throw new Stop(`${release.tag} was built from ${source}, which is not on origin/main`);
  const expected = provenance(source, minimumMail(repo, source));
  if (trailers(repo, release.object) !== expected || trailers(repo, release.commit) !== expected)
    throw new Stop(`${release.tag} and its commit must both carry these trailers:\n${expected}`);
  await inWorktree(repo, source, async (tree) => {
    await install(tree);
    if ((await build(repo, tree)) !== git(["rev-parse", `${release.commit}^{tree}`], repo))
      throw new Stop(`${release.tag} differs from a release build of its source ${source}`);
  });
}

async function build(repo: string, tree: string): Promise<string> {
  await step("Build the plugins", [bun, "scripts/plugins.ts", output, "--release"], tree);
  return storeTree(repo, output);
}

/** Store the build's bytes and modes as a git tree, without ignore rules or clean filters. */
async function storeTree(repo: string, directory: string): Promise<string> {
  const entries: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      entries.push(`040000 tree ${await storeTree(repo, path)}\t${entry.name}\0`);
    else if (entry.isFile()) {
      const mode = ((await lstat(path)).mode & 0o100) === 0 ? "100644" : "100755";
      const object = git(["hash-object", "-w", "--no-filters", path], repo);
      entries.push(`${mode} blob ${object}\t${entry.name}\0`);
    } else
      throw new Stop(`The plugin build contains ${path}, which is neither a file nor a directory`);
  }
  return git(["mktree", "-z"], repo, entries.join(""));
}

/** The oldest Mail version whose commands the mail plugin can use. */
function minimumMail(repo: string, commit: string): string {
  const client = git(["show", `${commit}:plugins/mail/client.ts`], repo);
  const minimum = /^export const MIN_MAIL_VERSION = "(\d+\.\d+\.\d+)";$/mu.exec(client)?.[1];
  if (minimum === undefined)
    throw new Stop("plugins/mail/client.ts must export MIN_MAIL_VERSION as a plain X.Y.Z string");
  return minimum;
}

async function requireMail(minimum: string): Promise<void> {
  const versions = Object.keys(record((await packumentOf(mailPackage))?.["versions"] ?? {}));
  if (!versions.some((version) => Bun.semver.satisfies(version, `>=${minimum}`)))
    throw new Stop(
      `The mail plugin needs Mail ${minimum} or later, and npm has no such version. Run mise run release for the runtime first.`,
    );
}

function provenance(source: string, minimum: string): string {
  return `Source-Commit: ${source}\nMail-Minimum: ${minimum}`;
}

function sourceOf(repo: string, release: Release): string {
  const source = /^Source-Commit: ([0-9a-f]{40})$/mu.exec(trailers(repo, release.object))?.[1];
  if (source === undefined) throw new Stop(`${release.tag} names no Source-Commit`);
  return source;
}

function trailers(repo: string, object: string): string {
  return git(["interpret-trailers", "--parse"], repo, git(["cat-file", "-p", object], repo));
}

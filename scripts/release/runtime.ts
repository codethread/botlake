/** The npm runtime set. Pushing its npm-v tag publishes it through .github/workflows/publish.yml. */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import type { Origin, Prepared, Release, Target } from "./origin.ts";
import { packTree, packumentOf, publicNames, publicPackages, unreleasedEntry } from "./packages.ts";
import { bun, git, progress, queued, record, scratch, step, Stop } from "./shell.ts";
import { checkCommit, commitAll, install, inWorktree, setVersion } from "./worktree.ts";

const manifests = publicPackages.map(({ directory }) => `${directory}/package.json`);
const pollMs = 15_000;
/** Covers a queued publish job, its 20-minute limit and npm's propagation. */
const publishLimitMs = 60 * 60_000;

export const runtime: Target = {
  name: "runtime",
  tagPrefix: "npm-v",
  ships: [
    // Match deleted manifests too: retired packages are no longer in publicPackages.
    ":(glob)packages/*/package.json",
    ":(glob)extensions/*/package.json",
    ...publicPackages.flatMap(({ directory, assets }) =>
      assets.map((asset) => `${directory}/${asset}`),
    ),
  ],
  sourceOf: (_repo, release) => release.commit,
  missing: (origin) =>
    unreleasedEntry(git(["show", `${origin.main}:CHANGELOG.md`], origin.repo)) === ""
      ? "CHANGELOG.md on origin/main must open with a ## Unreleased entry that says what users get. Land one, then rerun."
      : null,
  prepare,
  verify,
};

async function prepare(tree: string, version: string, origin: Origin): Promise<Prepared> {
  const changelogPath = join(tree, "CHANGELOG.md");
  const changelog = await readFile(changelogPath, "utf8");
  await requireUnpublished(await publicNames(tree), version);

  await setVersion(tree, manifests, version);
  await writeFile(changelogPath, changelog.replace("\n## Unreleased\n", `\n## ${version}\n`));
  const released = commitAll(tree, `chore(release): release runtime ${version}`);
  await install(tree);
  await checkCommit(tree, released, queued(["mise", "run", "verify"]));
  const archives = await packTwice(origin.repo, tree, released);
  await step(
    "Verify the packed archives in a new lake",
    queued([bun, "scripts/verify-release.ts", "--packed", "--archives", archives]),
    tree,
  );

  // Main must never share a version with npm, so the next patch opens in the same push.
  const next = version.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
  await setVersion(tree, manifests, next);
  await writeFile(
    changelogPath,
    changelog.replace("\n## Unreleased\n", `\n## Unreleased\n\n## ${version}\n`),
  );
  const opened = commitAll(tree, `chore(release): open runtime ${next}`);
  return {
    branches: [`${opened}:refs/heads/main`],
    commit: released,
    message: `Botlake runtime ${version}`,
  };
}

async function verify(repo: string, release: Release): Promise<void> {
  await inWorktree(repo, release.commit, async (tree) => {
    const names = await publicNames(tree);
    await published(repo, release, names);
    await install(tree);
    const archives = join(scratch, "published");
    await pack(tree, archives);
    await step(
      "Verify the published packages in a new lake",
      queued([bun, "scripts/verify-release.ts", "--archives", archives]),
      tree,
    );
  });
}

/** GitHub packs a fresh checkout, so the bytes under test must match packing one. */
async function packTwice(repo: string, tree: string, commit: string): Promise<string> {
  progress("Pack twice and compare the archives");
  const [checked, fresh] = [join(scratch, "checked"), join(scratch, "fresh")];
  await pack(tree, checked);
  await inWorktree(repo, commit, (clean) => pack(clean, fresh));
  for (const file of await readdir(fresh))
    if (!(await readFile(join(fresh, file))).equals(await readFile(join(checked, file))))
      throw new Stop(`${file} packs to different bytes from a fresh checkout of ${commit}`);
  return fresh;
}

async function pack(tree: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  await packTree(tree, destination);
}

/** npm remembers unpublished versions and never accepts one again. */
async function requireUnpublished(names: string[], version: string): Promise<void> {
  const packuments = await Promise.all(
    names.map(async (name) => ({ name, packument: await packumentOf(name) })),
  );
  const missing = packuments.filter(({ packument }) => packument === null).map(({ name }) => name);
  if (missing.length > 0)
    throw new Stop(`npm does not have ${missing.join(", ")}, and a workflow can only publish packages that exist.
Publish a placeholder for each from an npm account with 2FA, let the workflow publish it, then rerun:
  npm login
${missing.map((name) => `  (cd "$(mktemp -d)" && echo '{"name":"${name}","version":"0.0.0"}' > package.json && npm publish --access public)`).join("\n")}
${trust(missing)}`);
  const taken = packuments
    .filter(({ packument }) => version in record(packument?.["time"] ?? {}))
    .map(({ name }) => name);
  if (taken.length > 0)
    throw new Stop(
      `npm already used ${version} for ${taken.join(", ")}, and never accepts a version twice. Release a larger bump.`,
    );
}

async function published(repo: string, release: Release, names: string[]): Promise<void> {
  const deadline = Date.now() + publishLimitMs;
  let reported = "";
  for (;;) {
    const lookups = await Promise.allSettled(names.map((name) => packumentOf(name)));
    const served = lookups.filter(
      (lookup) =>
        lookup.status === "fulfilled" &&
        release.version in record(lookup.value?.["versions"] ?? {}),
    ).length;
    // The wait is long enough to meet a network fault, and the next poll asks again.
    const faults = lookups.filter(({ status }) => status === "rejected").length;
    const listed = `npm lists ${served}/${names.length} packages at ${release.version}${faults === 0 ? "" : ` (${faults} lookups failed)`}`;
    if (served === names.length) {
      progress(listed);
      return;
    }
    const publishing = publishRun(repo, release.tag);
    if (publishing?.status === "completed" && publishing.conclusion !== "success")
      throw new Stop(`The publish run ended in ${publishing.conclusion}: ${publishing.url}
${listed}. Read why with:
  gh run view ${publishing.databaseId} --log-failed
If npm or GitHub was at fault, run it again; it skips versions npm already has:
  gh run rerun ${publishing.databaseId} --failed
If npm refused the workflow's identity, its trust is missing or expired. Trust it again first:
  npm login
${trust(names)}`);
    const status = `${listed}; ${
      publishing === null
        ? `gh reports no publish run for ${release.tag} yet`
        : publishing.status === "completed"
          ? "the publish run passed, and npm can take several minutes to list it"
          : `the publish run is ${publishing.status}: ${publishing.url}`
    }`;
    if (Date.now() > deadline) throw new Stop(`Gave up waiting. ${status}`);
    if (status !== reported) progress(status);
    reported = status;
    await Bun.sleep(pollMs);
  }
}

const publishRuns = z.array(
  z.object({
    databaseId: z.number(),
    status: z.string(),
    conclusion: z.string(),
    url: z.string(),
  }),
);

/** The newest publish run for a tag, or null when there is none or gh cannot say. */
function publishRun(repo: string, tag: string): z.infer<typeof publishRuns>[number] | null {
  const child = Bun.spawnSync(
    // oxfmt-ignore
    ["gh", "run", "list", "--workflow", "publish.yml", "--branch", tag, "--limit", "1",
      "--json", "databaseId,status,conclusion,url"],
    { cwd: repo, stdout: "pipe", stderr: "ignore" },
  );
  if (child.exitCode !== 0) return null;
  return publishRuns.parse(JSON.parse(child.stdout.toString()))[0] ?? null;
}

function trust(names: string[]): string {
  return `  for package in ${names.join(" ")}; do
    npm trust github "$package" --repo codethread/botlake --file publish.yml --env npm --allow-publish --yes </dev/tty
    sleep 2
  done
Choose to skip 2FA for five minutes at the first prompt. Trust expires unless it publishes within two days.
To replace expired trust, first run npm trust list PACKAGE, then npm trust revoke PACKAGE --id ID.`;
}

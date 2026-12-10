/** The botlake and bl CLIs. Homebrew builds both from a tag's source archive and a bundle of its dependencies. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import { bundleName, sha256 } from "./homebrew/sources.ts";
import {
  latest,
  observe,
  pushMain,
  type Origin,
  type Prepared,
  type Release,
  type Target,
} from "./origin.ts";
import { bun, git, progress, queued, run, scratch, step, Stop, succeeds } from "./shell.ts";
import { checkCommit, commitAll, install, inWorktree } from "./worktree.ts";

const github = "https://github.com/codethread/botlake";
const homebrew = join(import.meta.dirname, "homebrew");
const history = z.array(
  z.looseObject({
    version: z.string(),
    date: z.string().optional(),
    // Parsed keys come first, so listing category keeps every entry's key order when rewritten.
    changes: z.array(
      z.looseObject({
        commit: z.string(),
        category: z.string().optional(),
        summary: z.string(),
      }),
    ),
  }),
);
const supervisor = [
  "cli/botlake/src",
  "cli/botlake/package.json",
  "cli/botlake/bun.lock",
  "cli/crates",
  "patches",
  "scripts/build-cli.ts",
];
/** The formula under a name of its own, so checking a release never touches the installed Botlake. */
const checkTap = "codethread/release-check";
const checkName = "botlake-release-check";
const checkFormula = `${checkTap}/${checkName}`;

/** The two archives a formula names: where they are now, and where Homebrew will fetch them. */
interface Sources {
  source: { path: string; url: string };
  bundle: { path: string; url: string };
}

export const cli: Target = {
  name: "cli",
  tagPrefix: "v",
  ships: [
    "cli",
    "patches",
    "scripts/build-cli.ts",
    "scripts/release/homebrew/botlake.rb.in",
    "scripts/release/homebrew/build.ts",
  ],
  sourceOf: (_repo, release) => release.commit,
  missing: (origin) =>
    history.parse(JSON.parse(git(["show", `${origin.main}:cli/changelog.json`], origin.repo)))[0]
      ?.date === undefined
      ? null
      : "cli/changelog.json on origin/main must open with an undated release that says what users get. Land one, then rerun.",
  prepare,
  verify,
};

async function prepare(tree: string, version: string, origin: Origin): Promise<Prepared> {
  await install(tree);
  await stampChangelog(tree, version);
  await writeFile(join(tree, "cli/VERSION"), `${version}\n`);
  const commit = commitAll(tree, `chore(cli): release cli ${version}`);
  await checkCommit(tree, commit, queued(["mise", "run", "verify"]));

  const source = join(scratch, `v${version}.tar.gz`);
  git(["archive", "--prefix=botlake/", `--output=${source}`, commit], tree);
  const bundle = await bundleSources(source, version);
  const formula = await render({
    source: { path: source, url: pathToFileURL(source).href },
    bundle: { path: bundle, url: pathToFileURL(bundle).href },
  });
  const changed = !succeeds(
    ["diff", "--quiet", latest(origin, cli.tagPrefix).commit, origin.main, "--", ...supervisor],
    origin.repo,
  );
  await inHomebrew(formula, async (bin) => {
    if (!changed) return;
    await step("Run the supervisor checks", queued(["mise", "run", "verify:supervisor"]), tree);
    const report = join(scratch, "soak.json");
    await step(
      "Soak the supervisor for an hour",
      [bun, "scripts/supervisor-soak.ts", join(bin, "botlake"), "3600", report],
      tree,
    );
  });
  return {
    branches: [`${commit}:refs/heads/main`],
    commit,
    message: `Botlake CLI ${version}`,
  };
}

/** Publish the sources, and give users the formula only once Homebrew has installed it here. */
async function verify(repo: string, release: Release): Promise<void> {
  const { tag, version } = release;
  const sourceUrl = `${github}/archive/refs/tags/${tag}.tar.gz`;
  const source = await download(sourceUrl, `${tag}.tar.gz`);
  if (!isPublished(repo, tag)) await publishSources(repo, release, source);
  const asset = `${bundleName(version)}.tar.gz`;
  const bundleUrl = `${github}/releases/download/${tag}/${asset}`;
  const formula = await render({
    source: { path: source, url: sourceUrl },
    bundle: { path: await download(bundleUrl, asset), url: bundleUrl },
  });
  await inHomebrew(formula);

  const { main } = observe(repo);
  await inWorktree(repo, main, async (tree) => {
    await writeFile(join(tree, "Formula/botlake.rb"), formula);
    if (git(["status", "--porcelain"], tree) === "") return;
    progress("Push the formula");
    pushMain(repo, commitAll(tree, `chore(homebrew): publish Botlake CLI ${tag}`));
  });
}

/** Date the unreleased entry, and name the commit that landed each of its changes. */
async function stampChangelog(tree: string, version: string): Promise<void> {
  const path = join(tree, "cli/changelog.json");
  const [unreleased, ...released] = history.parse(JSON.parse(await readFile(path, "utf8")));
  if (unreleased === undefined) throw new Stop("cli/changelog.json is empty");
  const changes = unreleased.changes.map((change) => ({
    ...change,
    commit: git(
      ["log", "-1", "--format=%h", `-S${JSON.stringify(change.summary)}`, "--", path],
      tree,
    ),
  }));
  const date = new Date().toISOString().slice(0, 10);
  const stamped = [{ version, date, changes }, ...released];
  await writeFile(path, JSON.stringify(stamped, null, 2));
  run([bun, "run", "oxfmt", "--write", path], tree);
  run([bun, "run", "changelog:generate"], tree);
}

/** Write the bundle beside its source. cargo vendor needs a real toolchain on PATH, not a mise or rustup shim. */
async function bundleSources(source: string, version: string): Promise<string> {
  const path = `${run(["brew", "--prefix", "rust"], scratch).trim()}/bin:${process.env["PATH"]}`;
  const argv = ["env", `PATH=${path}`, bun, join(homebrew, "bundle.ts"), source, dirname(source)];
  await step("Bundle the dependency sources", argv, scratch);
  return join(dirname(source), `${bundleName(version)}.tar.gz`);
}

async function render({ source, bundle }: Sources): Promise<string> {
  const template = await readFile(join(homebrew, "botlake.rb.in"), "utf8");
  return template
    .replace("@SOURCE_URL@", source.url)
    .replace("@SOURCE_SHA256@", sha256(source.path))
    .replace("@BUNDLE_URL@", bundle.url)
    .replace("@BUNDLE_SHA256@", sha256(bundle.path));
}

/** Install a formula beside this machine's Botlake, linking nothing, and test what it installed. */
async function inHomebrew(
  formula: string,
  use: (bin: string) => Promise<void> = async () => {},
): Promise<void> {
  const tap = join(
    run(["brew", "--repository"], scratch).trim(),
    "Library/Taps",
    "codethread/homebrew-release-check",
  );
  // A killed run leaves its keg behind.
  Bun.spawnSync(brew("uninstall", "--force", checkFormula), { stdout: "ignore", stderr: "ignore" });
  await mkdir(join(tap, "Formula"), { recursive: true });
  await writeFile(
    join(tap, "Formula", `${checkName}.rb`),
    formula
      .replace("class Botlake ", "class BotlakeReleaseCheck ")
      .replace('  license "MIT"\n', '$&\n  keg_only "it only checks a release"\n'),
  );
  try {
    run(brew("trust", "--formula", checkFormula), scratch);
    await step(
      "Install the formula beside this machine's Botlake",
      queued(brew("install", "--build-from-source", checkFormula)),
      scratch,
    );
    await step("Run the formula's test", queued(brew("test", checkFormula)), scratch);
    const bin = join(run(brew("--prefix", checkFormula), scratch).trim(), "bin");
    await step(
      "Smoke the installed CLIs",
      queued([bun, join(homebrew, "../../installed-cli-smoke.ts"), bin]),
      scratch,
    );
    await use(bin);
  } finally {
    for (const argv of [
      ["uninstall", "--force", checkFormula],
      ["untrust", "--formula", checkFormula],
      ["untap", checkTap],
    ])
      Bun.spawnSync(brew(...argv), { stdout: "ignore", stderr: "ignore" });
  }
}

/** Homebrew, kept from updating, upgrading or tidying anything else on this machine. */
function brew(...args: string[]): string[] {
  const off = [
    "AUTO_UPDATE",
    "AUTOREMOVE",
    "INSTALL_CLEANUP",
    "INSTALL_UPGRADE",
    "INSTALLED_DEPENDENTS_CHECK",
    "ASK",
  ];
  return ["env", ...off.map((name) => `HOMEBREW_NO_${name}=1`), "brew", ...args];
}

function isPublished(repo: string, tag: string): boolean {
  const argv = ["gh", "release", "view", tag, "--json", "isDraft", "--jq", ".isDraft"];
  const view = Bun.spawnSync(argv, { cwd: repo, stdout: "pipe", stderr: "ignore" });
  const draft = view.stdout.toString().trim();
  // gh uploads to a draft and then publishes it, so an interrupted run can leave one.
  if (draft === "true") run(["gh", "release", "delete", tag, "--yes"], repo);
  return draft === "false";
}

async function publishSources(repo: string, release: Release, source: string): Promise<void> {
  const { tag, version } = release;
  const bundle = await bundleSources(source, version);
  const notes = git(["show", `${release.commit}:cli/CHANGELOG.md`], repo).split(/^## .*\n/mu)[1];
  const path = join(scratch, "notes.md");
  await writeFile(path, notes?.trim() ?? "");
  progress(`Publish ${tag} on GitHub`);
  // oxfmt-ignore
  run(["gh", "release", "create", tag, bundle, "--verify-tag", "--latest",
    "--title", `Botlake CLI ${tag}`, "--notes-file", path], repo);
}

async function download(url: string, name: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Stop(`${url} answered ${response.status}`);
  const directory = join(scratch, "download");
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await Bun.write(path, response);
  return path;
}

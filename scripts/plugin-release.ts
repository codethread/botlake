import { lstat, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { packumentOf } from "./release/packages.ts";
import { describe, lockstep, pluginVersions } from "./release/plugins.ts";
import {
  bun,
  fail,
  git,
  install,
  extract,
  record,
  report,
  run,
  succeeds,
  tail,
  type Verdict,
} from "./release/shell.ts";

const usage = `Usage: bun scripts/plugin-release.ts COMMAND VERSION [options]

Mechanical steps of the plugin-release workflow. Each command prints one JSON verdict
{ ok, message, evidence } and exits 0 when ok, 1 when the condition does not hold.

  bump VERSION        set every harness plugin manifest to VERSION
  unreleased VERSION  origin has no plugins-vVERSION tag and VERSION is newer than every plugins-v tag there
  main VERSION        --ref (default origin/main) carries VERSION in every plugin manifest
  mail VERSION        the MIN_MAIL_VERSION declared at --ref (default origin/main) is published on npm
  publish VERSION     build --commit (on origin/main) with \`scripts/plugins.ts --release\` and push
                      that output as a commit on dist-plugins with an annotated plugins-vVERSION tag
                      (failures may carry evidence.failure: released, superseded or unconfirmed)
  released VERSION    origin's plugins-vVERSION tag is annotated, on dist-plugins, and its tree equals
                      a release build of the source commit it names

Options: --ref REF, --commit SHA

publish touches no checkout or local ref: it writes objects directly and pushes the
branch and tag atomically, so a failed run leaves nothing to clean up and can simply be rerun.`;

const branch = "dist-plugins";
const mailPackage = "@botlake/extension-mail";
const minimumPattern = /^export const MIN_MAIL_VERSION = "(\d+\.\d+\.\d+)";$/mu;
const sha = /^[0-9a-f]{40}$/u;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ref: { type: "string", default: "origin/main" },
    commit: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const [command, version] = positionals;
if (values.help || command === undefined) {
  console.log(usage);
  process.exit(values.help ? 0 : 2);
}
if (version === undefined || !/^\d+\.\d+\.\d+$/u.test(version))
  fail(`${command} requires a semantic VERSION`);
const tag = `plugins-v${version}`;
const repo = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();

report(
  await (async (): Promise<Verdict> => {
    switch (command) {
      case "bump":
        return bump(version);
      case "unreleased":
        return unreleased(version);
      case "main":
        return carries(version, values.ref);
      case "mail":
        return mailPublished(resolveSource(values.ref));
      case "publish":
        if (values.commit === undefined) fail("publish requires --commit SHA");
        return publish(version, values.commit);
      case "released":
        return released(version);
      default:
        return fail(`Unknown command ${command}`);
    }
  })(),
);

async function bump(target: string): Promise<Verdict> {
  const versions = await pluginVersions((path) => readFile(join(repo, path), "utf8"));
  for (const path of versions.keys()) {
    const manifest = record(JSON.parse(await readFile(join(repo, path), "utf8")));
    await writeFile(
      join(repo, path),
      `${JSON.stringify({ ...manifest, version: target }, null, 2)}\n`,
    );
  }
  return { ok: true, message: `Set ${versions.size} plugin manifests to ${target}` };
}

/** Tags are never reused, and Claude only replaces its cache when the version changes. */
function unreleased(target: string): Verdict {
  const tagged = git(["ls-remote", "--tags", "origin", "refs/tags/plugins-v*"], repo)
    .split("\n")
    .map((line) => /refs\/tags\/plugins-v(\d+\.\d+\.\d+)$/u.exec(line)?.[1])
    .filter((item) => item !== undefined);
  if (tagged.includes(target))
    return { ok: false, message: `origin already has ${tag}`, evidence: { failure: "released" } };
  const newer = tagged.filter((item) => Bun.semver.order(item, target) >= 0);
  return newer.length > 0
    ? {
        ok: false,
        message: `origin has newer plugin tags: ${newer.map((v) => `plugins-v${v}`).join(", ")}`,
        evidence: { failure: "superseded" },
      }
    : { ok: true, message: `${tag} is unreleased and newer than every plugins-v tag on origin` };
}

async function carries(target: string, ref: string): Promise<Verdict> {
  const commit = resolveSource(ref);
  const versions = await versionsAt(commit);
  const carried = lockstep(versions);
  const message = `${ref} (${commit.slice(0, 7)}) carries ${carried === null ? describe(versions) : `plugins ${carried}`}`;
  return carried === target ? { ok: true, message, evidence: { commit } } : { ok: false, message };
}

/** A plugin that needs a Mail command no published lake has must not ship. */
function minimumAt(commit: string): string {
  const minimum = minimumPattern.exec(git(["show", `${commit}:plugins/mail/client.ts`], repo))?.[1];
  if (minimum === undefined)
    throw new Error(`plugins/mail/client.ts at ${commit} declares no MIN_MAIL_VERSION`);
  return minimum;
}

async function mailPublished(commit: string, minimum = minimumAt(commit)): Promise<Verdict> {
  const versions = record((await packumentOf(mailPackage))?.["versions"] ?? {});
  return minimum in versions
    ? {
        ok: true,
        message: `npm serves ${mailPackage}@${minimum}, the minimum at ${commit.slice(0, 7)}`,
        evidence: { commit, minimum },
      }
    : {
        ok: false,
        message: `The mail plugin at ${commit.slice(0, 7)} needs Mail ${minimum}, which npm does not serve; release the runtime first`,
        evidence: { commit, minimum },
      };
}

async function publish(target: string, commit: string): Promise<Verdict> {
  if (!sha.test(commit)) fail("--commit must be a full commit SHA");
  if (!onMain(commit)) return { ok: false, message: `${commit} is not on origin/main` };
  // Observe the branch before checking versions. A concurrent release must invalidate our push.
  const parent = remoteRef(`refs/heads/${branch}`);
  const available = unreleased(target);
  if (!available.ok) return available;
  const minimum = minimumAt(commit);
  const mail = await mailPublished(commit, minimum);
  if (!mail.ok) return mail;

  const built = await build(commit, target);
  if (typeof built === "string") return { ok: false, message: built };
  if (parent !== null) fetchObjects(parent);
  const message = `plugins ${target}\n\nSource-Commit: ${commit}\nMail-Minimum: ${minimum}\n`;
  const release = git(
    ["commit-tree", built.tree, ...(parent === null ? [] : ["-p", parent]), "-m", message],
    repo,
  ).trim();
  const tagger = git(["var", "GIT_COMMITTER_IDENT"], repo).trim();
  const annotated = run(
    ["git", "mktag"],
    repo,
    {},
    `object ${release}\ntype commit\ntag ${tag}\ntagger ${tagger}\n\n${message}`,
  ).trim();
  // Atomic: origin gains both the branch commit and the tag, or neither.
  const destination = git(["remote", "get-url", "--push", "--all", "origin"], repo).trim();
  if (destination.includes("\n"))
    throw new Error("An atomic release requires one push destination");
  // Git can match a raw URL to origin and update its tracking refs. Give this push its
  // own invocation-local remote with no fetch refspec, retaining the checkout's Git config.
  const pushRemote = `plugin-release-${crypto.randomUUID()}`;
  const pushed = Bun.spawnSync(
    [
      "git",
      "-c",
      `remote.${pushRemote}.url=${destination}`,
      "push",
      "--quiet",
      "--atomic",
      "--no-follow-tags",
      `--force-with-lease=refs/heads/${branch}:${parent ?? ""}`,
      "--recurse-submodules=no",
      "--",
      pushRemote,
      `${release}:refs/heads/${branch}`,
      `${annotated}:refs/tags/${tag}`,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  if (pushed.exitCode !== 0)
    return {
      ok: false,
      message: `Could not confirm the atomic push of ${tag}; check released before retrying: ${tail(pushed.stderr.toString())}`,
      evidence: { failure: "unconfirmed" },
    };
  return {
    ok: true,
    message: `Pushed ${tag} (${release.slice(0, 7)} on ${branch}) built from ${commit.slice(0, 7)}`,
    evidence: { commit, release, tree: built.tree },
  };
}

async function released(target: string): Promise<Verdict> {
  const annotated = remoteRef(`refs/tags/${tag}`);
  if (annotated === null) return { ok: false, message: `origin has no ${tag} tag` };
  const release = remoteRef(`refs/tags/${tag}^{}`);
  if (release === null) return { ok: false, message: `${tag} on origin is not annotated` };
  const head = remoteRef(`refs/heads/${branch}`);
  if (head === null) return { ok: false, message: `origin has no ${branch} branch` };
  fetchObjects(annotated, head);
  if (!succeeds(["merge-base", "--is-ancestor", release, head], repo))
    return { ok: false, message: `${tag} (${release.slice(0, 7)}) is not on ${branch}` };
  const trailers = (type: string, object: string) =>
    run(["git", "interpret-trailers", "--parse"], repo, {}, git(["cat-file", type, object], repo));
  const provenance = trailers("tag", annotated);
  const commit = /^Source-Commit: ([0-9a-f]{40})$/mu.exec(provenance)?.[1];
  if (commit === undefined) return { ok: false, message: `${tag} names no Source-Commit` };
  if (!onMain(commit))
    return { ok: false, message: `${tag}'s source ${commit.slice(0, 7)} is not on origin/main` };
  const expected = `Source-Commit: ${commit}\nMail-Minimum: ${minimumAt(commit)}\n`;
  if (provenance !== expected || trailers("commit", release) !== expected)
    return { ok: false, message: `${tag} or its dist commit has incorrect provenance trailers` };
  const built = await build(commit, target);
  if (typeof built === "string") return { ok: false, message: built };
  const tree = git(["rev-parse", `${release}^{tree}`], repo).trim();
  return tree === built.tree
    ? {
        ok: true,
        message: `${tag} is on ${branch} and matches a release build of ${commit.slice(0, 7)}`,
        evidence: { commit, release, tree },
      }
    : {
        ok: false,
        message: `${tag} tree ${tree.slice(0, 7)} differs from rebuilding ${commit.slice(0, 7)} (${built.tree.slice(0, 7)})`,
      };
}

/** Release-build a commit with its own build script and hash the output as a git tree. */
async function build(commit: string, target: string): Promise<{ tree: string } | string> {
  const versions = await versionsAt(commit);
  if (lockstep(versions) !== target)
    return `${commit.slice(0, 7)} carries ${describe(versions)}, not ${target}`;
  const scratch = await mkdtemp(join(tmpdir(), "botlake-plugins-"));
  try {
    const source = join(scratch, "source");
    await extract(repo, commit, source);
    await install(source);
    const output = join(scratch, "out");
    run([bun, "scripts/plugins.ts", output, "--release"], source);
    return { tree: await outputTree(output) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Store the build bytes and modes, without git add's ignore rules or checkout-specific clean filters. */
async function outputTree(directory: string): Promise<string> {
  const entries: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    let object: string;
    if (entry.isDirectory()) object = `040000 tree ${await outputTree(path)}`;
    else if (entry.isSymbolicLink())
      object = `120000 blob ${run(["git", "hash-object", "-w", "--stdin"], repo, {}, await readlink(path)).trim()}`;
    else if (entry.isFile()) {
      const mode = ((await lstat(path)).mode & 0o100) !== 0 ? "100755" : "100644";
      object = `${mode} blob ${git(["hash-object", "-w", "--no-filters", path], repo).trim()}`;
    } else throw new Error(`Cannot release special file: ${path}`);
    entries.push(`${object}\t${entry.name}\0`);
  }
  return run(["git", "mktree", "-z"], repo, {}, entries.join("")).trim();
}

/** Fetch only the observed objects, never FETCH_HEAD, tracking refs or a checkout. */
function fetchObjects(...objects: string[]): void {
  git(
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--refmap=",
      "--no-recurse-submodules",
      "origin",
      ...objects,
    ],
    repo,
  );
}

function onMain(commit: string): boolean {
  const main = resolveSource("origin/main");
  // merge-base peels tags. Our public Source-Commit must itself name a commit object.
  return (
    succeeds(["merge-base", "--is-ancestor", commit, main], repo) &&
    git(["cat-file", "-t", commit], repo).trim() === "commit"
  );
}

function resolveSource(ref: string): string {
  if (ref !== "origin/main")
    return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo).trim();
  const main = remoteRef("refs/heads/main");
  if (main === null) throw new Error("origin has no main branch");
  fetchObjects(main);
  return main;
}

async function versionsAt(commit: string): Promise<Map<string, string>> {
  return pluginVersions(async (path) => git(["show", `${commit}:${path}`], repo));
}

function remoteRef(ref: string): string | null {
  return /^([0-9a-f]{40})\t/u.exec(git(["ls-remote", "origin", ref], repo))?.[1] ?? null;
}

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import {
  firstHeading,
  integrity,
  manifestVersions,
  packTree,
  packumentOf,
  publicNames,
  publicPackages,
} from "./release/packages.ts";
import {
  bun,
  environment,
  fail,
  git,
  install,
  materialize,
  record,
  report,
  succeeds,
  tail,
  type Verdict,
} from "./release/shell.ts";
import {
  alive,
  describeProgress,
  enterPhase,
  finished,
  readVerification,
  startVerification,
  type Stage,
} from "./release/verification.ts";

const usage = `Usage: bun scripts/release.ts COMMAND VERSION [options]

Mechanical steps of the runtime-release workflow. Each command prints one JSON verdict
{ ok, message, evidence } and exits 0 when ok, 1 when the condition does not hold.

  unpublished VERSION      npm has every public package and has never had VERSION for any of them
  bump VERSION             set every public manifest to VERSION (then run bun install)
  pack VERSION             pack HEAD into the evidence directory and record its commit
  candidate VERSION        judge the evidence for its recorded commit: exits 1 while packed
                           verification runs, then 0 with evidence.sound true or false
  published VERSION        exits 1 while the publish workflow or the published verifier runs, then
                           0 with evidence.served true or false
  tag VERSION              tag the landed "chore(release): release runtime VERSION" commit on
                           origin/main as annotated npm-vVERSION and push the tag, which
                           publishes it through .github/workflows/publish.yml
  opened VERSION           origin has an annotated npm-vVERSION tag matching the archives on --ref
                           (default origin/main), which records VERSION and carries unreleased --next
  verify VERSION           (internal) the detached verifier behind candidate and published

Options: --digest D, --ref REF, --next NEXT, --gate ID (the polling gate),
         --stage candidate|published, --lock PATH (queue heavy verification)

Evidence lives in <canonical root>/.worktrees/.release-artifacts/VERSION.`;

const publishRunSchema = z.object({
  status: z.string(),
  conclusion: z.string(),
  url: z.string(),
});

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    digest: { type: "string" },
    ref: { type: "string", default: "origin/main" },
    next: { type: "string" },
    gate: { type: "string", default: "manual" },
    stage: { type: "string" },
    lock: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const [command, version] = positionals;
if (values.help || command === undefined) {
  console.log(usage);
  process.exit(values.help ? 0 : 2);
}
if (!/^\d+\.\d+\.\d+$/u.test(version ?? "")) fail(`${command} requires a semantic VERSION`);

const repo = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
const canonical = dirname(
  git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo).trim(),
);
const evidence = join(canonical, ".worktrees/.release-artifacts", version ?? "");

const verdict = await (async (): Promise<Verdict> => {
  switch (command) {
    case "unpublished":
      return unpublished(required(version));
    case "bump":
      return bump(required(version));
    case "pack":
      return pack(required(version));
    case "candidate":
      return candidate(required(version));
    case "published":
      return published(required(version));
    case "tag":
      return tagRelease(required(version));
    case "opened":
      return opened(required(version), values.ref, required(values.next));
    case "verify":
      return verifyStage(stageOf(values.stage), required(values.digest));
    default:
      return fail(`Unknown command ${command}`);
  }
})();
report(verdict);

/** npm keeps unpublished versions in `time`, and never accepts them again. */
async function unpublished(target: string): Promise<Verdict> {
  const taken: string[] = [];
  const missing: string[] = [];
  for (const name of await publicNames(repo)) {
    const packument = await packumentOf(name);
    if (packument === null) {
      missing.push(name);
      continue;
    }
    const time = record(packument["time"] ?? {});
    if (target in record(packument["versions"] ?? {}) || target in time)
      taken.push(`${name}@${target}`);
  }
  // npm trusts a workflow only for a package that already exists.
  if (missing.length > 0)
    return {
      ok: false,
      message: `npm does not have ${missing.join(", ")}; publish a 0.0.0 placeholder by hand, then run \`npm trust github\` as docs/engdocs/npm-release.md describes`,
      evidence: { missing },
    };
  return taken.length > 0
    ? { ok: false, message: `npm already has ${taken.join(", ")}`, evidence: { taken } }
    : { ok: true, message: `No public package has ever been published at ${target}` };
}

async function bump(target: string): Promise<Verdict> {
  for (const { directory } of publicPackages) {
    const path = join(repo, directory, "package.json");
    const manifest = record(JSON.parse(await readFile(path, "utf8")));
    await writeFile(path, `${JSON.stringify({ ...manifest, version: target }, null, 2)}\n`);
  }
  return {
    ok: true,
    message: `Set ${publicPackages.length} public manifests to ${target}; run bun install`,
  };
}

/** Pack the committed HEAD, not the working tree, so archives always match a commit. */
async function pack(target: string): Promise<Verdict> {
  if (remoteTag(target) !== null)
    return { ok: false, message: `origin already tags ${target}; never repack a tagged version` };
  const commit = git(["rev-parse", "HEAD"], repo).trim();
  const tree = await materialize(repo, commit);
  if (!(await manifestVersions(tree)).every((item) => item === target))
    return {
      ok: false,
      message: `HEAD ${commit} does not carry ${target} in every public manifest`,
    };
  await mkdir(evidence, { recursive: true });
  for (const file of await readdir(evidence))
    if (file.endsWith(".tgz")) await rm(join(evidence, file));
  await packTree(tree, evidence);
  await writeFile(join(evidence, "COMMIT"), `${commit}\n`);
  return {
    ok: true,
    message: `Packed ${commit} into ${evidence}`,
    evidence: { commit, digest: await digestOf() },
  };
}

/** Judge the exact candidate before any approval or publication; a verdict exits 0 either way. */
async function candidate(target: string): Promise<Verdict> {
  const commit = (await readFile(join(evidence, "COMMIT"), "utf8").catch(() => "")).trim();
  const unsound = (reason: string): Verdict => ({
    ok: true,
    message: `Unsound: ${reason}`,
    evidence: { sound: false, commit, reason },
  });
  if (!/^[0-9a-f]{40}$/u.test(commit)) return unsound(`${evidence}/COMMIT is missing`);
  if (remoteTag(target) !== null) return unsound(`origin already tags ${target}`);
  git(["fetch", "--quiet", "origin"], repo);
  if (!succeeds(["merge-base", "--is-ancestor", "origin/main", commit], repo))
    return unsound(`${commit} does not contain origin/main`);
  const tree = await materialize(repo, commit);
  const versions = await manifestVersions(tree);
  if (!versions.every((item) => item === target))
    return unsound(`Public manifests at ${commit} carry ${[...new Set(versions)].join(", ")}`);
  const heading = firstHeading(await readFile(join(tree, "CHANGELOG.md"), "utf8"));
  if (heading?.version !== target || heading.title === "Unreleased")
    return unsound(`CHANGELOG.md at ${commit} must open with a titled ## ${target} entry`);

  const digest = await digestOf();
  const progress = await verification("candidate", digest, 0, () => evidenceMismatch(tree, commit));
  switch (progress.phase) {
    case "running":
      return {
        ok: false,
        message: `Packed verification of ${commit.slice(0, 7)}: ${progress.message}`,
        evidence: { commit, digest },
      };
    case "failed":
      return unsound(`Packed verification failed for ${commit}: ${progress.output}`);
    case "passed":
      return {
        ok: true,
        message: `${target} at ${commit} is sound`,
        evidence: { sound: true, commit, digest },
      };
  }
}

/** Poll cheaply until npm lists every version, then judge the published verifier from the release commit. */
async function published(target: string): Promise<Verdict> {
  const commit = (await readFile(join(evidence, "COMMIT"), "utf8")).trim();
  const names = await publicNames(repo);
  const missing: string[] = [];
  for (const name of names)
    if (!(target in record((await packumentOf(name))?.["versions"] ?? {}))) missing.push(name);
  if (missing.length > 0) {
    const listed = `npm lists ${names.length - missing.length}/${names.length} at ${target}; waiting for ${missing.join(", ")}`;
    const publishing = publishRun(target);
    if (publishing?.status === "completed" && publishing.conclusion !== "success") {
      const reason = `the publish workflow ended in ${publishing.conclusion}: ${publishing.url}`;
      return {
        ok: true,
        message: `${reason}; ${listed}`,
        evidence: { served: false, commit, reason },
      };
    }
    return {
      ok: false,
      message:
        publishing === null
          ? `No publish workflow run found for npm-v${target}: ${listed}`
          : publishing.status === "completed"
            ? `Published; waiting for npm propagation, expected for several minutes: ${listed}`
            : `The publish workflow is ${publishing.status} (${publishing.url}): ${listed}`,
      evidence: { phase: "propagating" },
    };
  }
  const progress = await verification("published", await digestOf(), 1);
  switch (progress.phase) {
    case "running":
      return {
        ok: false,
        message: `npm lists all ${names.length} archives; published verification ${progress.message}`,
        evidence: { phase: "verifying" },
      };
    case "failed":
      return {
        ok: true,
        message: `Published verification failed ${progress.runs} times: ${progress.output}`,
        evidence: { served: false, commit, reason: progress.output },
      };
    case "passed":
      return {
        ok: true,
        message: `npm serves all ${names.length} ${target} archives with matching integrity`,
        evidence: { served: true, commit },
      };
  }
}

/** The latest publish workflow run for the release tag; null when there is none or gh cannot say. */
function publishRun(target: string): z.infer<typeof publishRunSchema> | null {
  const child = Bun.spawnSync(
    [
      "gh",
      "run",
      "list",
      "--workflow",
      "publish.yml",
      "--branch",
      `npm-v${target}`,
      "--limit",
      "1",
      "--json",
      "status,conclusion,url",
    ],
    { cwd: repo, stdout: "pipe", stderr: "ignore" },
  );
  if (child.exitCode !== 0) return null;
  return z.array(publishRunSchema).parse(JSON.parse(child.stdout.toString()))[0] ?? null;
}

/** Tag the landed release commit; squash landing leaves no worktree or reported SHA to tag from. */
async function tagRelease(target: string): Promise<Verdict> {
  git(["fetch", "--quiet", "origin"], repo);
  const title = `chore(release): release runtime ${target}`;
  const gated = (await readFile(join(evidence, "COMMIT"), "utf8")).trim();
  // A candidate prepared again after landing may already be main's history, leaving nothing to squash.
  const landed = succeeds(["merge-base", "--is-ancestor", gated, "origin/main"], repo)
    ? gated
    : git(["log", "--first-parent", "-n", "200", "--format=%H %s", "origin/main"], repo)
        .split("\n")
        .find((line) => line.slice(41) === title)
        ?.slice(0, 40);
  if (landed === undefined)
    return {
      ok: false,
      message: `origin/main has no recent commit titled "${title}"; land the release first`,
    };
  const name = `npm-v${target}`;
  const remote = remoteTag(target);
  if (remote !== null)
    return remote === landed
      ? { ok: true, message: `origin already tags ${landed} as ${name}`, evidence: { landed } }
      : {
          ok: false,
          message: `origin's ${name} names ${remote}, not the landed ${landed}; never move a release tag`,
        };
  const mismatch = await evidenceMismatch(await materialize(repo, landed), landed);
  if (mismatch !== null)
    return { ok: false, message: `The landed ${landed} does not match the archives: ${mismatch}` };
  const local = Bun.spawnSync(
    ["git", "rev-parse", "-q", "--verify", `refs/tags/${name}^{commit}`],
    {
      cwd: repo,
      stdout: "pipe",
    },
  );
  const existing = local.exitCode === 0 ? local.stdout.toString().trim() : null;
  if (existing !== null && existing !== landed)
    return { ok: false, message: `Local ${name} names ${existing}; delete it and rerun` };
  if (existing === null) git(["tag", "-a", name, "-m", `Botlake runtime ${target}`, landed], repo);
  git(["push", "--quiet", "origin", `refs/tags/${name}`], repo);
  return {
    ok: true,
    message: `Tagged the landed ${landed} as ${name} on origin`,
    evidence: { landed },
  };
}

/** The release is finished only when main records it and no longer shares a version with npm. */
async function opened(released: string, ref: string, expected: string): Promise<Verdict> {
  git(["fetch", "--quiet", "origin"], repo);
  const sha = git(["rev-parse", ref], repo).trim();
  const tag = `npm-v${released}`;
  const tagged = remoteTag(released);
  if (tagged === null) return { ok: false, message: `origin has no annotated ${tag} tag` };
  git(["fetch", "--quiet", "origin", `refs/tags/${tag}`], repo);
  if (!succeeds(["merge-base", "--is-ancestor", tagged, sha], repo))
    return { ok: false, message: `${tag} (${tagged.slice(0, 7)}) is not on ${ref}` };
  const mismatch = await evidenceMismatch(await materialize(repo, tagged), tagged);
  if (mismatch !== null)
    return { ok: false, message: `${tag} does not match the published archives: ${mismatch}` };
  const changelog = git(["show", `${sha}:CHANGELOG.md`], repo);
  const entry = new RegExp(`^## ${released.replaceAll(".", "\\.")} — (?!Unreleased$).+$`, "mu");
  if (!entry.test(changelog))
    return { ok: false, message: `${ref} lacks the titled ${released} changelog entry` };
  const versions = new Set<string>();
  for (const { directory } of publicPackages)
    versions.add(
      String(
        record(JSON.parse(git(["show", `${sha}:${directory}/package.json`], repo)))["version"],
      ),
    );
  const [next] = versions;
  if (versions.size !== 1 || next === undefined)
    return { ok: false, message: `${ref} public manifests disagree: ${[...versions].join(", ")}` };
  if (next !== expected)
    return { ok: false, message: `${ref} carries ${next}; open exactly ${expected}` };
  const heading = firstHeading(changelog);
  if (heading?.version !== next || heading.title !== "Unreleased")
    return { ok: false, message: `${ref} CHANGELOG.md must open with ## ${next} — Unreleased` };
  const taken = await unpublished(next);
  return taken.ok
    ? {
        ok: true,
        message: `${tag} matches the published archives; ${ref} (${sha.slice(0, 7)}) carries unreleased ${next}`,
        evidence: { sha, tag: tagged, next },
      }
    : taken;
}

/** The commit origin's annotated npm-v tag names. */
function remoteTag(target: string): string | null {
  const listed = git(["ls-remote", "origin", `refs/tags/npm-v${target}^{}`], repo);
  return /^([0-9a-f]{40})\t/u.exec(listed)?.[1] ?? null;
}

/** Repack a commit and compare every archive byte-for-byte with the evidence. */
async function evidenceMismatch(tree: string, commit: string): Promise<string | null> {
  const repacked = await mkdtemp(join(tmpdir(), "botlake-repack-"));
  try {
    await packTree(tree, repacked);
    const expected = (await readdir(repacked)).toSorted();
    const actual = (await readdir(evidence)).filter((file) => file.endsWith(".tgz")).toSorted();
    if (expected.join() !== actual.join())
      return `Evidence archives differ from the set packed at ${commit}`;
    for (const file of expected)
      if (!(await readFile(join(repacked, file))).equals(await readFile(join(evidence, file))))
        return `${file} differs from packing ${commit}`;
    return null;
  } finally {
    await rm(repacked, { recursive: true, force: true });
  }
}

/** A digest over the commit and every archive, so publication refuses anything the gate did not see. */
async function digestOf(): Promise<string> {
  const hash = createHash("sha256").update(await readFile(join(evidence, "COMMIT"), "utf8"));
  for (const file of (await readdir(evidence)).filter((item) => item.endsWith(".tgz")).toSorted())
    hash.update(`${file} ${await integrity(join(evidence, file))}\n`);
  return hash.digest("hex").slice(0, 16);
}

type Progress =
  | { phase: "passed" }
  | { phase: "failed"; output: string; runs: number }
  | { phase: "running"; message: string };

/**
 * Poll the detached verifier for this digest, starting it when none is running. A pass is reused;
 * a failure is final for the gate that saw it after `retries` automatic reruns.
 */
async function verification(
  stage: Stage,
  digest: string,
  retries: number,
  precheck: () => Promise<string | null> = async () => null,
): Promise<Progress> {
  const state = await readVerification(evidence, stage);
  const current = state?.digest === digest ? state : null;
  if (current?.phase === "passed") return { phase: "passed" };
  if (current !== null && !finished(current) && alive(current))
    return { phase: "running", message: describeProgress(current, values.lock) };
  const sameGate = current !== null && current.gate === values.gate;
  if (current?.phase === "failed" && sameGate && current.runs > retries)
    return { phase: "failed", output: current.output ?? "no output", runs: current.runs };
  const problem = await precheck();
  if (problem !== null) return { phase: "failed", output: problem, runs: 0 };
  const started = await startVerification({
    evidence,
    stage,
    digest,
    gate: values.gate,
    // A verifier that died without a verdict does not use up a rerun.
    runs: sameGate ? current.runs + (current.phase === "failed" ? 1 : 0) : 1,
    argv: [
      bun,
      import.meta.path,
      "verify",
      required(version),
      "--stage",
      stage,
      "--digest",
      digest,
      ...(values.lock === undefined ? [] : ["--lock", values.lock]),
    ],
    cwd: repo,
  });
  const previous =
    current === null
      ? ""
      : current.phase === "failed"
        ? `rerunning after a failure (${current.output ?? "no output"}); `
        : finished(current)
          ? ""
          : "restarted after the previous verifier died; ";
  return { phase: "running", message: `${previous}${describeProgress(started, values.lock)}` };
}

/** The detached worker: install, queue for the lock, verify, and record each phase. */
async function verifyStage(stage: Stage, digest: string): Promise<Verdict> {
  const commit = (await readFile(join(evidence, "COMMIT"), "utf8")).trim();
  const tree = await materialize(repo, commit);
  try {
    if (values.lock !== undefined) {
      await enterPhase(evidence, stage, digest, "installing");
      await install(tree);
      await enterPhase(evidence, stage, digest, "queued");
      const queued = Bun.spawnSync(
        [
          "qlock",
          "exec",
          "--lock",
          values.lock,
          "-w",
          "1800",
          "--",
          bun,
          import.meta.path,
          "verify",
          required(version),
          "--stage",
          stage,
          "--digest",
          digest,
        ],
        { cwd: repo, env: environment(), stdout: "pipe", stderr: "pipe" },
      );
      const state = await readVerification(evidence, stage);
      if (state?.digest === digest && !finished(state))
        await enterPhase(
          evidence,
          stage,
          digest,
          "failed",
          `qlock exited ${queued.exitCode}: ${tail(queued.stderr.toString())}`,
        );
    } else {
      // Without --lock this is either a direct run or the command qlock runs once queued.
      await enterPhase(evidence, stage, digest, "verifying");
      await install(tree);
      const verified = heavy(
        [
          bun,
          "scripts/verify-release.ts",
          ...(stage === "candidate" ? ["--packed"] : []),
          "--archives",
          evidence,
        ],
        tree,
      );
      if (verified.ok) await enterPhase(evidence, stage, digest, "passed");
      else await enterPhase(evidence, stage, digest, "failed", verified.output);
    }
  } catch (error) {
    await enterPhase(
      evidence,
      stage,
      digest,
      "failed",
      error instanceof Error ? error.message : String(error),
    );
  }
  const state = await readVerification(evidence, stage);
  if (stage === "published" && state?.phase === "passed")
    await rm(tree, { recursive: true, force: true });
  return {
    ok: state?.phase === "passed",
    message: `${stage} verification ${state?.phase ?? "lost"}: ${state?.output ?? ""}`,
  };
}

/** Heavy verification runs without queueing; the detached worker holds the lock around it. */
function heavy(argv: string[], cwd: string): { ok: boolean; output: string } {
  const child = Bun.spawnSync(argv, { cwd, env: environment(), stdout: "pipe", stderr: "pipe" });
  return {
    ok: child.exitCode === 0,
    output: tail(`${child.stderr.toString()}${child.stdout.toString()}`),
  };
}

function stageOf(value: string | undefined): Stage {
  if (value !== "candidate" && value !== "published")
    fail("--stage must be candidate or published");
  return value;
}

function required(value: string | undefined): string {
  if (value === undefined) fail(`${command} is missing a required argument; see --help`);
  return value;
}

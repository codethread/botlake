import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { archiveName, packumentOf, publicPackages, registry } from "./release/packages.ts";
import {
  bun,
  environment,
  exists,
  fail,
  git,
  install,
  materialize,
  record,
  report,
  run,
  succeeds,
  tail,
  type Verdict,
} from "./release/shell.ts";
import {
  alive,
  describeProgress,
  elapsed,
  enterPhase,
  finished,
  readVerification,
  startVerification,
  type Stage,
} from "./release/verification.ts";

const usage = `Usage: bun scripts/release.ts COMMAND VERSION [options]

Mechanical steps of the runtime-release workflow. Each command prints one JSON verdict
{ ok, message, evidence } and exits 0 when ok, 1 when the condition does not hold.

  access                   NPM_TOKEN can publish every public package
  unpublished VERSION      npm has never had VERSION for any public package
  bump VERSION             set every public manifest to VERSION (then run bun install)
  pack VERSION             pack HEAD into the evidence directory and record its commit
  candidate VERSION        judge the evidence for its recorded commit: exits 1 while packed
                           verification runs, then 0 with evidence.sound true or false
  publish VERSION          publish archives npm lacks (--digest and --credential required);
                           failures carry evidence.failure: retryable, evidence-changed,
                           credential or conflict
  published VERSION        exits 1 while npm propagates or the published verifier runs, then 0
                           with evidence.served true or false
  tag VERSION              tag the landed "chore(release): release runtime VERSION" commit on
                           origin/main as annotated npm-vVERSION and push the tag
  opened VERSION           origin has an annotated npm-vVERSION tag matching the archives on --ref
                           (default origin/main), which records VERSION and carries unreleased --next
  verify VERSION           (internal) the detached verifier behind candidate and published

Options: --digest D, --credential F, --ref REF, --next NEXT, --gate ID (the polling gate),
         --stage candidate|published, --lock PATH (queue heavy verification)

Evidence lives in <canonical root>/.worktrees/.release-artifacts/VERSION. The npm credential
is only the NPM_TOKEN environment variable; ~/.npmrc is ignored.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    digest: { type: "string" },
    credential: { type: "string" },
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
if (command !== "access" && !/^\d+\.\d+\.\d+$/u.test(version ?? ""))
  fail(`${command} requires a semantic VERSION`);

const repo = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
const canonical = dirname(
  git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo).trim(),
);
const evidence = join(canonical, ".worktrees/.release-artifacts", version ?? "");

const verdict = await (async (): Promise<Verdict> => {
  switch (command) {
    case "access":
      return access();
    case "unpublished":
      return unpublished(required(version));
    case "bump":
      return bump(required(version));
    case "pack":
      return pack(required(version));
    case "candidate":
      return candidate(required(version));
    case "publish":
      return publish(required(version), required(values.digest), required(values.credential));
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

/** Prove NPM_TOKEN authenticates and may publish each public package without a one-time password. */
async function access(): Promise<Verdict> {
  const token = process.env["NPM_TOKEN"];
  if (token === undefined || token === "")
    return { ok: false, message: "NPM_TOKEN is not set in this environment" };
  const credential = createHash("sha256").update(token).digest("hex").slice(0, 12);
  const headers = { authorization: `Bearer ${token}` };
  const whoami = await fetch(`${registry}/-/whoami`, { headers });
  if (!whoami.ok)
    return {
      ok: false,
      message: `npm rejected NPM_TOKEN with ${whoami.status}: expired, revoked or outside its CIDR allowlist`,
      evidence: { credential },
    };
  const { username } = record(await whoami.json());
  if (typeof username !== "string") throw new TypeError("npm whoami returned no username");

  const tokens = record(await registryJson(`${registry}/-/npm/v1/tokens`, headers));
  const mask = `${token.slice(0, 8)}...${token.slice(-4)}`;
  const entries = Array.isArray(tokens["objects"]) ? tokens["objects"].map(record) : [];
  const entry = entries.find((item) => item["token"] === mask);
  if (entry === undefined)
    return {
      ok: false,
      message: `NPM_TOKEN is not in ${username}'s token list`,
      evidence: { credential },
    };
  const expiry = typeof entry["expiry"] === "string" ? entry["expiry"] : null;
  const problems = [
    entry["revoked"] !== null && entry["revoked"] !== undefined ? "revoked" : null,
    entry["readonly"] === true ? "read-only" : null,
    entry["bypass_2fa"] === false ? "publishing requires a one-time password" : null,
    expiry !== null && Date.parse(expiry) < Date.now() + 6 * 3_600_000
      ? `expires at ${expiry}`
      : null,
    Array.isArray(entry["permissions"]) &&
    !entry["permissions"]
      .map(record)
      .some((item) => item["name"] === "package" && item["action"] === "write")
      ? "lacks package write permission"
      : null,
  ].filter((problem) => problem !== null);

  const allPackages =
    !Array.isArray(entry["scopes"]) ||
    entry["scopes"]
      .map(record)
      .some((scope) => scope["name"] === null || scope["name"] === "@botlake");
  for (const name of await publicNames(repo)) {
    const response = await fetch(
      `${registry}/-/package/${encodeURIComponent(name)}/collaborators`,
      {
        headers,
      },
    );
    if (response.status === 404) {
      if (!allPackages) problems.push(`cannot create ${name}: token is limited to named packages`);
      continue;
    }
    if (!response.ok) throw new Error(`Collaborator lookup for ${name} failed: ${response.status}`);
    const permission = record(await response.json())[username];
    if (permission !== "write" && permission !== "read-write")
      problems.push(`${username} cannot write ${name}`);
  }
  const facts = { credential, user: username, expiry, cidr: entry["cidr"] ?? null };
  return problems.length > 0
    ? { ok: false, message: `NPM_TOKEN cannot publish: ${problems.join("; ")}`, evidence: facts }
    : {
        ok: true,
        message: `${username} can publish the public set until ${expiry ?? "revoked"}`,
        evidence: facts,
      };
}

/** npm keeps unpublished versions in `time`, and never accepts them again. */
async function unpublished(target: string): Promise<Verdict> {
  const taken: string[] = [];
  for (const name of await publicNames(repo)) {
    const packument = await packumentOf(name);
    if (packument === null) continue;
    const time = record(packument["time"] ?? {});
    if (target in record(packument["versions"] ?? {}) || target in time)
      taken.push(`${name}@${target}`);
  }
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
  if (await exists(join(evidence, "accepted.txt")))
    return {
      ok: false,
      message: `${evidence} already has npm acceptances; never repack a published version`,
    };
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
  if (await exists(join(evidence, "accepted.txt")))
    return unsound(`${evidence} already has npm acceptances`);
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

/** Publish only versions npm lacks and has never accepted from this evidence. */
async function publish(target: string, digest: string, credential: string): Promise<Verdict> {
  if ((await digestOf()) !== digest)
    return {
      ok: false,
      message: `Evidence no longer matches gated digest ${digest}; re-gate the candidate`,
      evidence: { failure: "evidence-changed" },
    };
  const authority = await access();
  if (!authority.ok)
    return { ...authority, evidence: { ...authority.evidence, failure: "credential" } };
  if (authority.evidence?.["credential"] !== credential)
    return {
      ok: false,
      message: `NPM_TOKEN here is not the credential ${credential} the access gate proved`,
      evidence: { failure: "credential" },
    };
  const acceptedPath = join(evidence, "accepted.txt");
  const accepted = (await readFile(acceptedPath, "utf8").catch(() => "")).split("\n");
  const userconfig = await mkdtemp(join(tmpdir(), "botlake-npm-"));
  const results: Record<string, string> = {};
  try {
    // npm expands ${NPM_TOKEN} itself, so the token never reaches disk.
    await writeFile(
      join(userconfig, "npmrc"),
      `${registry.replace(/^https:/u, "")}/:_authToken=\${NPM_TOKEN}\n`,
      { mode: 0o600 },
    );
    for (const name of await publicNames(repo)) {
      const spec = `${name}@${target}`;
      const archive = join(evidence, archiveName(name, target));
      const onNpm = record(record((await packumentOf(name))?.["versions"] ?? {})[target] ?? {});
      if (onNpm["dist"] !== undefined) {
        if (record(onNpm["dist"])["integrity"] !== (await integrity(archive)))
          return {
            ok: false,
            message: `${spec} on npm differs from ${archive}`,
            evidence: { ...results, failure: "conflict" },
          };
        results[spec] = "available";
        continue;
      }
      if (accepted.includes(spec)) {
        results[spec] = "accepted, awaiting distribution";
        continue;
      }
      const child = Bun.spawnSync(
        [
          "npm",
          "publish",
          archive,
          "--registry",
          registry,
          "--access",
          "public",
          "--ignore-scripts",
        ],
        {
          cwd: userconfig,
          env: { ...process.env, NPM_CONFIG_USERCONFIG: join(userconfig, "npmrc") },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (child.exitCode !== 0) {
        const stderr = tail(child.stderr.toString());
        return {
          ok: false,
          message: `npm publish ${spec} failed: ${stderr}`,
          evidence: { ...results, failure: publishFailure(stderr) },
        };
      }
      await appendFile(acceptedPath, `${spec}\n`);
      results[spec] = "accepted";
    }
  } finally {
    await rm(userconfig, { recursive: true, force: true });
  }
  return { ok: true, message: `npm accepted or serves every ${target} archive`, evidence: results };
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
    const accepted = await stat(join(evidence, "accepted.txt")).catch(() => null);
    return {
      ok: false,
      message:
        accepted === null
          ? `Nothing was published from this evidence yet: ${listed}`
          : `Waiting for npm propagation, expected for several minutes after acceptance (last acceptance ${elapsed(accepted.mtime.toISOString())} ago): ${listed}`,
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

/** Tag the landed release commit; squash landing leaves no worktree or reported SHA to tag from. */
async function tagRelease(target: string): Promise<Verdict> {
  git(["fetch", "--quiet", "origin"], repo);
  const title = `chore(release): release runtime ${target}`;
  const landed = git(["log", "--first-parent", "-n", "200", "--format=%H %s", "origin/main"], repo)
    .split("\n")
    .find((line) => line.slice(41) === title)
    ?.slice(0, 40);
  if (landed === undefined)
    return {
      ok: false,
      message: `origin/main has no recent commit titled "${title}"; land the release first`,
    };
  const name = `npm-v${target}`;
  const remote = /^([0-9a-f]{40})\t/u.exec(
    git(["ls-remote", "origin", `refs/tags/${name}^{}`], repo),
  )?.[1];
  if (remote !== undefined)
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
  const remote = git(["ls-remote", "origin", `refs/tags/${tag}^{}`], repo);
  const tagged = /^([0-9a-f]{40})\t/u.exec(remote)?.[1];
  if (tagged === undefined) return { ok: false, message: `origin has no annotated ${tag} tag` };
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

async function publicNames(root: string): Promise<string[]> {
  return Promise.all(
    publicPackages.map(async ({ directory }) => {
      const { name } = record(
        JSON.parse(await readFile(join(root, directory, "package.json"), "utf8")),
      );
      if (typeof name !== "string") throw new TypeError(`${directory} has no package name`);
      return name;
    }),
  );
}

async function manifestVersions(root: string): Promise<string[]> {
  return Promise.all(
    publicPackages.map(async ({ directory }) =>
      String(
        record(JSON.parse(await readFile(join(root, directory, "package.json"), "utf8")))[
          "version"
        ],
      ),
    ),
  );
}

function firstHeading(changelog: string): { version: string; title: string } | null {
  const match = /^## (\S+) — (.+)$/mu.exec(changelog);
  return match?.[1] === undefined || match[2] === undefined
    ? null
    : { version: match[1], title: match[2] };
}

async function packTree(tree: string, destination: string): Promise<void> {
  for (const { directory } of publicPackages)
    run(
      [bun, "pm", "pack", "--destination", destination, "--ignore-scripts"],
      join(tree, directory),
    );
}

/** A digest over the commit and every archive, so publication refuses anything the gate did not see. */
async function digestOf(): Promise<string> {
  const hash = createHash("sha256").update(await readFile(join(evidence, "COMMIT"), "utf8"));
  for (const file of (await readdir(evidence)).filter((item) => item.endsWith(".tgz")).toSorted())
    hash.update(`${file} ${await integrity(join(evidence, file))}\n`);
  return hash.digest("hex").slice(0, 16);
}

async function integrity(path: string): Promise<string> {
  return `sha512-${createHash("sha512")
    .update(await readFile(path))
    .digest("base64")}`;
}

async function registryJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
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

/** Credentials need a fresh access proof; anything else may succeed on a later run. */
function publishFailure(stderr: string): "credential" | "retryable" {
  return /E401|ENEEDAUTH|EOTP|one-time password|E403[\s\S]*(authenticat|permission|forbidden|token)/iu.test(
    stderr,
  ) && !/previously published|cannot publish over/iu.test(stderr)
    ? "credential"
    : "retryable";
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

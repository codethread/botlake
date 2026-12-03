import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { archiveName, publicPackages, registry } from "./release/packages.ts";

const usage = `Usage: bun scripts/release.ts COMMAND VERSION [options]

Mechanical steps of the runtime-release workflow. Each command prints one JSON verdict
{ ok, message, evidence } and exits 0 when ok, 1 when the condition does not hold.

  access                   NPM_TOKEN can publish every public package
  unpublished VERSION      npm has never had VERSION for any public package
  bump VERSION             set every public manifest to VERSION (then run bun install)
  pack VERSION             pack HEAD into the evidence directory and record its commit
  candidate VERSION        the evidence is sound for its recorded commit
  publish VERSION          publish archives npm lacks (--digest and --credential required)
  published VERSION        npm serves the full set and the published verifier passes
  opened VERSION           origin has an annotated npm-vVERSION tag matching the archives on --ref
                           (default origin/main), which records VERSION and carries a newer unreleased one

Options: --digest D, --credential F, --ref REF, --lock PATH (queue heavy verification)

Evidence lives in <canonical root>/.worktrees/.release-artifacts/VERSION. The npm credential
is only the NPM_TOKEN environment variable; ~/.npmrc is ignored.`;

interface Verdict {
  ok: boolean;
  message: string;
  evidence?: Record<string, unknown>;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    digest: { type: "string" },
    credential: { type: "string" },
    ref: { type: "string", default: "origin/main" },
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

const bun = process.execPath;
const trees = join(tmpdir(), "botlake-release");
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
    case "opened":
      return opened(required(version), values.ref);
    default:
      return fail(`Unknown command ${command}`);
  }
})();
console.log(JSON.stringify(verdict, null, 2));
process.exit(verdict.ok ? 0 : 1);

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
  if (typeof username !== "string") throw new Error("npm whoami returned no username");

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
  const tree = await materialize(commit);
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

/** Check the exact candidate before any approval or publication. */
async function candidate(target: string): Promise<Verdict> {
  const commit = (await readFile(join(evidence, "COMMIT"), "utf8").catch(() => "")).trim();
  if (!/^[0-9a-f]{40}$/u.test(commit))
    return { ok: false, message: `${evidence}/COMMIT is missing` };
  if (await exists(join(evidence, "accepted.txt")))
    return { ok: false, message: `${evidence} already has npm acceptances` };
  git(["fetch", "--quiet", "origin"], repo);
  if (!succeeds(["merge-base", "--is-ancestor", "origin/main", commit]))
    return { ok: false, message: `${commit} does not contain origin/main` };
  const tree = await materialize(commit);
  const versions = await manifestVersions(tree);
  if (!versions.every((item) => item === target))
    return {
      ok: false,
      message: `Public manifests at ${commit} carry ${[...new Set(versions)].join(", ")}`,
    };
  const heading = firstHeading(await readFile(join(tree, "CHANGELOG.md"), "utf8"));
  if (heading?.version !== target || heading.title === "Unreleased")
    return {
      ok: false,
      message: `CHANGELOG.md at ${commit} must open with a titled ## ${target} entry`,
    };

  const mismatch = await evidenceMismatch(tree, commit);
  if (mismatch !== null) return { ok: false, message: mismatch };

  await install(tree);
  const verified = heavy(
    [bun, "scripts/verify-release.ts", "--packed", "--archives", evidence],
    tree,
  );
  return verified.ok
    ? {
        ok: true,
        message: `${target} at ${commit} is sound`,
        evidence: { commit, digest: await digestOf() },
      }
    : { ok: false, message: `Packed verification failed for ${commit}: ${verified.output}` };
}

/** Publish only versions npm lacks and has never accepted from this evidence. */
async function publish(target: string, digest: string, credential: string): Promise<Verdict> {
  if ((await digestOf()) !== digest)
    return {
      ok: false,
      message: `Evidence no longer matches gated digest ${digest}; re-gate the candidate`,
    };
  const authority = await access();
  if (!authority.ok) return authority;
  if (authority.evidence?.["credential"] !== credential)
    return {
      ok: false,
      message: `NPM_TOKEN here is not the credential ${credential} the access gate proved`,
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
            evidence: results,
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
      if (child.exitCode !== 0)
        return {
          ok: false,
          message: `npm publish ${spec} failed: ${tail(child.stderr.toString())}`,
          evidence: results,
        };
      await appendFile(acceptedPath, `${spec}\n`);
      results[spec] = "accepted";
    }
  } finally {
    await rm(userconfig, { recursive: true, force: true });
  }
  return { ok: true, message: `npm accepted or serves every ${target} archive`, evidence: results };
}

/** Poll cheaply until npm lists every version, then run the published verifier from the release commit. */
async function published(target: string): Promise<Verdict> {
  const commit = (await readFile(join(evidence, "COMMIT"), "utf8")).trim();
  const names = await publicNames(repo);
  const missing: string[] = [];
  for (const name of names)
    if (!(target in record((await packumentOf(name))?.["versions"] ?? {}))) missing.push(name);
  if (missing.length > 0)
    return {
      ok: false,
      message: `npm lists ${names.length - missing.length}/${names.length} at ${target}; waiting for ${missing.join(", ")}`,
    };
  const tree = await materialize(commit);
  await install(tree);
  const verified = heavy([bun, "scripts/verify-release.ts", "--archives", evidence], tree);
  if (!verified.ok)
    return { ok: false, message: `Published verification is not passing yet: ${verified.output}` };
  await rm(tree, { recursive: true, force: true });
  return {
    ok: true,
    message: `npm serves all ${names.length} ${target} archives with matching integrity`,
    evidence: { commit },
  };
}

/** The release is finished only when main records it and no longer shares a version with npm. */
async function opened(released: string, ref: string): Promise<Verdict> {
  git(["fetch", "--quiet", "origin"], repo);
  const sha = git(["rev-parse", ref], repo).trim();
  const tag = `npm-v${released}`;
  const remote = git(["ls-remote", "origin", `refs/tags/${tag}^{}`], repo);
  const tagged = /^([0-9a-f]{40})\t/u.exec(remote)?.[1];
  if (tagged === undefined) return { ok: false, message: `origin has no annotated ${tag} tag` };
  git(["fetch", "--quiet", "origin", `refs/tags/${tag}`], repo);
  if (!succeeds(["merge-base", "--is-ancestor", tagged, sha]))
    return { ok: false, message: `${tag} (${tagged.slice(0, 7)}) is not on ${ref}` };
  const mismatch = await evidenceMismatch(await materialize(tagged), tagged);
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
  if (Bun.semver.order(next, released) !== 1)
    return { ok: false, message: `${ref} still carries ${next}; open a version after ${released}` };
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
      if (typeof name !== "string") throw new Error(`${directory} has no package name`);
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

/** Extract a commit once per machine; packing needs no install, verification does. */
async function materialize(commit: string): Promise<string> {
  const tree = join(trees, commit);
  if (await exists(join(tree, ".extracted"))) return tree;
  await rm(tree, { recursive: true, force: true });
  await mkdir(tree, { recursive: true });
  const archive = Bun.spawn(["git", "archive", commit], { cwd: repo, stdout: "pipe" });
  const extract = Bun.spawn(["tar", "-x", "-C", tree], { stdin: archive.stdout });
  if ((await archive.exited) !== 0 || (await extract.exited) !== 0)
    throw new Error(`Could not extract ${commit}`);
  await writeFile(join(tree, ".extracted"), "");
  return tree;
}

async function install(tree: string): Promise<void> {
  if (await exists(join(tree, ".installed"))) return;
  run([bun, "install", "--frozen-lockfile", "--ignore-scripts"], tree);
  await writeFile(join(tree, ".installed"), "");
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

async function packumentOf(name: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${registry}/${encodeURIComponent(name)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Registry lookup for ${name} failed: ${response.status}`);
  return record(await response.json());
}

async function registryJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
}

/** Heavy verification queues behind other full suites when a lock is given. */
function heavy(argv: string[], cwd: string): { ok: boolean; output: string } {
  const queued =
    values.lock === undefined
      ? argv
      : ["qlock", "exec", "--lock", values.lock, "-w", "1800", "--", ...argv];
  const child = Bun.spawnSync(queued, { cwd, env: environment(), stdout: "pipe", stderr: "pipe" });
  return {
    ok: child.exitCode === 0,
    output: tail(`${child.stderr.toString()}${child.stdout.toString()}`),
  };
}

function run(argv: string[], cwd: string): string {
  const child = Bun.spawnSync(argv, { cwd, env: environment(), stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0)
    throw new Error(`${argv.join(" ")} failed in ${cwd}: ${tail(child.stderr.toString())}`);
  return child.stdout.toString();
}

// Extracted trees carry the repository's mise.toml; trust them without recording trust globally.
function environment(): Record<string, string | undefined> {
  return { ...process.env, MISE_TRUSTED_CONFIG_PATHS: trees };
}

function git(args: string[], cwd: string): string {
  return run(["git", ...args], cwd);
}

function succeeds(args: string[]): boolean {
  return (
    Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "ignore", stderr: "ignore" }).exitCode ===
    0
  );
}

async function exists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

function tail(text: string): string {
  return text.trim().split("\n").slice(-12).join("\n");
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return Object.fromEntries(Object.entries(value));
}

function required(value: string | undefined): string {
  if (value === undefined) fail(`${command} is missing a required argument; see --help`);
  return value;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

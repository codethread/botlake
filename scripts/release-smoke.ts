// Run: mise run smoke:release [--full] — rehearses scripts/release.ts as its caller meets it.
//
// Everything outward is disposable: origin is a bare repository seeded with the latest real tags, npm is a local
// registry that proxies the real one and accepts publications, gh prints a canned publish run, and "GitHub
// Actions" is a clone of the pushed tag running publish-runtime.ts. The release scripts run unmodified except
// for one commit on the disposable main, which points them at that registry and replaces `mise run verify` with a
// script each case rewrites to fail, kill the release or move main. --full runs the real checks in the last
// release of each target. It needs network access, and the plugin cases need scripts/plugin-smoke.ts's harnesses
// only with --full.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

const { values } = parseArgs({ options: { full: { type: "boolean", default: false } } });
const source = join(import.meta.dirname, "..");
const npm = "https://registry.npmjs.org";
const runUrl = "https://github.example/actions/runs/1";
const publication = z.looseObject({
  name: z.string(),
  versions: z.record(z.string(), z.looseObject({ dist: z.looseObject({ tarball: z.string() }) })),
  _attachments: z.record(z.string(), z.object({ data: z.string() })),
});
type Publication = z.infer<typeof publication>;

const dir = await realpath(await mkdtemp(join(tmpdir(), "release-smoke-")));
const origin = join(dir, "origin.git");
const repo = join(dir, "repo");
const bin = join(dir, "bin");
const checks = join(dir, "checks.sh");
const pidFile = join(dir, "pid");
const published = new Map<string, Publication[]>();
/** Lookups the registry still has to fail, standing in for a network fault during the wait. */
const network = { faults: 0 };
const registry = Bun.serve({ port: 0, idleTimeout: 120, fetch: serveNpm });
const env: Record<string, string | undefined> = {
  ...process.env,
  PATH: `${bin}:${process.env["PATH"] ?? ""}`,
  NPM_CONFIG_USERCONFIG: join(dir, "npmrc"),
  MISE_TRUSTED_CONFIG_PATHS: dir,
};
// A major release is refused when either is set, and the cases below set them on purpose.
delete env["BL_ACTOR"];
delete env["CLAUDECODE"];

const install = `bun install --frozen-lockfile --ignore-scripts
(cd cli/botlake && bun install --frozen-lockfile --ignore-scripts)`;
const identity = "-c user.name=Mover -c user.email=mover@example.invalid";
const killRelease = `kill -9 "$(cat ${pidFile})"`;

try {
  await seed();
  const runtimeTag = latestTag("npm-v");
  const pluginTag = latestTag("plugins-v");

  log("status is read-only and names what is unreleased");
  const status = await release([]);
  assert.equal(status.code, 0);
  assert.match(status.output, new RegExp(`runtime: last released ${runtimeTag.slice(5)}\\n`, "u"));
  assert.match(status.output, /plugins: last released [\d.]+\n/u);

  log("refusals change nothing");
  const before = originRefs();
  await refuses(["cli", "patch"], /docs\/engdocs\/cli-release\.md/u);
  await refuses(["runtime"], /Usage: mise run release/u);
  await refuses(["runtime", "major"], /stdin is not a TTY/u);
  await refuses(["runtime", "major"], /BL_ACTOR is set/u, { BL_ACTOR: "agent" });
  await refuses(["plugins", "major"], /CLAUDECODE is set/u, { CLAUDECODE: "1" });
  for (const name of ["BL_ACTOR", "CLAUDECODE"]) {
    const agent = await inTerminal("1.0.0\r", { [name]: "1" });
    assert.notEqual(agent.code, 0);
    assert.match(agent.output, new RegExp(`${name} is set`, "u"));
  }
  await landChange("feat: give the major release something to ship");
  const person = await inTerminal("0.9.9\r", {});
  assert.notEqual(person.code, 0);
  assert.match(person.output, /Type \d+\.0\.0 to release runtime/u);
  assert.match(person.output, /Not confirmed, so nothing was released/u);
  await land("docs: empty the changelog entry", "CHANGELOG.md", (text) =>
    text.replace(/^## Unreleased$[\s\S]*?(?=^## )/mu, "## Unreleased\n\n"),
  );
  await refuses(["runtime", "patch"], /must open with a ## Unreleased entry/u);
  assert.equal(releasedRefs(originRefs()), releasedRefs(before));

  await rehearse("runtime", runtimeTag, "npm-v");
  await rehearse("plugins", pluginTag, "plugins-v");
  log("PASS");
} finally {
  await registry.stop(true);
  await rm(dir, { recursive: true, force: true });
}

/** Break a release on each side of its push, converge on one, then run the next in a single command. */
async function rehearse(target: "runtime" | "plugins", last: string, prefix: string) {
  const releasing = [target, "patch"];
  const first = bump(last, prefix);
  const mainMoved = `git clone --quiet ${origin} "$PWD.mover"
git -C "$PWD.mover" ${identity} commit --quiet --allow-empty -m "docs: land during the checks"
git -C "$PWD.mover" push --quiet origin main
rm -rf "$PWD.mover"`;
  await landChange(`feat: change both targets before ${first}`);

  log(`${target}: failures before the push leave origin alone`);
  let refs = originRefs();
  await writeFile(checks, "echo 'a check failed'; exit 1\n");
  await refuses(releasing, /Run every check on [0-9a-f]{7} failed[\s\S]*a check failed/u);
  assert.equal(originRefs(), refs);
  await writeFile(checks, `${killRelease}\n`);
  assert.equal((await release(releasing)).code, 137);
  assert.equal(originRefs(), refs);
  await writeFile(checks, `${install}\n`);
  await hook("update", 'case "$1" in refs/tags/*) echo "smoke refuses tags" >&2; exit 1;; esac');
  await refuses(releasing, /origin refused [\s\S]*nothing was released[\s\S]*smoke refuses tags/u);
  await rm(join(origin, "hooks/update"));
  assert.equal(originRefs(), refs);
  await writeFile(checks, `${install}\n${mainMoved}\n`);
  await refuses(releasing, /origin\/main moved during the checks, and nothing was released/u);
  assert.equal(releasedRefs(originRefs()), releasedRefs(refs));

  log(`${target}: killed straight after the push`);
  await writeFile(checks, `${install}\n`);
  await hook("post-receive", killRelease);
  assert.equal((await release(releasing)).code, 137);
  await rm(join(origin, "hooks/post-receive"));
  assert.equal(latestTag(prefix), first);
  await landChange(`fix: land after ${first} was pushed`);
  refs = originRefs();
  if (target === "runtime") {
    log("runtime: the publish run failed");
    await publishRun("failure");
    await refuses(releasing, new RegExp(`ended in failure: ${runUrl}[\\s\\S]*gh run rerun 1`, "u"));
    assert.equal(originRefs(), refs);
    await publishFromActions(first);
  }

  log(`${target}: the rerun finishes ${first} and starts nothing`);
  const finished = await succeeds(releasing);
  assert.match(finished, /finishing it instead of starting another/u);
  assert.match(finished, /Not yet released: commits landed since \(1\)/u);
  assert.equal(originRefs(), [...refs.split("\n"), closedLine(first)].toSorted().join("\n"));
  assertReleasedOnce(target, first);

  const second = bump(first, prefix);
  log(`${target}: ${second} in one command${values.full ? " with every real check" : ""}`);
  if (values.full) await writeFile(checks, "mise run verify:real\n");
  if (target === "runtime") await publishRun("in_progress");
  const [output] = await Promise.all([
    succeeds(releasing),
    target === "runtime" ? publishWhenPushed(second) : undefined,
  ]);
  assert.match(output, new RegExp(`Released and verified ${target} `, "u"));
  if (target === "runtime") assert.match(output, /\(1 lookups failed\)/u);
  assertReleasedOnce(target, second);
  await refuses(
    releasing,
    new RegExp(`Nothing the ${target} ships has changed since ${second}`, "u"),
  );
}

function assertReleasedOnce(target: string, tag: string): void {
  const version = tag.replace(/^\D+/u, "");
  const subjects = git(origin, "log", "--format=%s", "main").split("\n");
  const releases = subjects.filter((line) => line.endsWith(`release ${target} ${version}`));
  assert.equal(releases.length, 1, `main has one release commit for ${tag}`);
  assert.equal(git(origin, "cat-file", "-t", tag), "tag");
  if (target === "plugins") {
    assert.equal(git(origin, "rev-parse", "dist-plugins"), git(origin, "rev-parse", `${tag}^{}`));
    return;
  }
  assert.ok(git(origin, "show", `${tag}:CHANGELOG.md`).includes(`\n## ${version}\n`));
  assert.match(
    git(origin, "show", "main:CHANGELOG.md"),
    new RegExp(`\n## Unreleased\n[\\s\\S]*\n## ${version.replaceAll(".", "\\.")}\n`, "u"),
  );
  const carried = z
    .object({ version: z.string() })
    .parse(JSON.parse(git(origin, "show", "main:packages/core/package.json"))).version;
  assert.equal(carried, bump(version, ""), "main opens the next patch");
}

async function seed(): Promise<void> {
  await mkdir(bin);
  await writeFile(
    join(dir, "npmrc"),
    `//localhost:${registry.port}/:_authToken=smoke\nupdate-notifier=false\n`,
  );
  await writeFile(join(bin, "gh"), `#!/bin/sh\ncat ${join(dir, "runs.json")}\n`);
  await chmod(join(bin, "gh"), 0o755);
  await writeFile(join(dir, "runs.json"), "[]");
  git(source, "fetch", "--quiet", "--tags", "origin", "dist-plugins");
  const dist = git(source, "rev-parse", "FETCH_HEAD");
  const tags = ["npm-v", "plugins-v", "v"].map((prefix) => newest(source, prefix));
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(
    source,
    "push",
    "--quiet",
    "--no-verify",
    "--no-follow-tags",
    origin,
    "HEAD:refs/heads/main",
    `${dist}:refs/heads/dist-plugins`,
    ...tags.map((tag) => `refs/tags/${tag}`),
    ...tags.slice(0, 2).map((tag) => `refs/tags/${tag}^{commit}:refs/closed/${tag}`),
  );
  git(dir, "clone", "--quiet", origin, repo);
  git(repo, "config", "user.name", "Release smoke");
  git(repo, "config", "user.email", "smoke@example.invalid");
  await edit("scripts/release/packages.ts", (text) =>
    text.replace(`"${npm}"`, `"http://localhost:${registry.port}"`),
  );
  await edit("mise.toml", (text) =>
    text.replace("[tasks.verify]", `[tasks.verify]\nrun = "sh ${checks}"\n\n[tasks."verify:real"]`),
  );
  if (!values.full) await writeFile(join(repo, "scripts/plugin-smoke.ts"), "");
  git(repo, "add", "--all");
  push("chore: point the release at the smoke's npm and checks");
  sh(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], repo);
}

/** A commit that reaches both targets' users, with its runtime changelog entry. */
async function landChange(subject: string): Promise<void> {
  git(repo, "pull", "--quiet", "--rebase", "origin", "main");
  await edit("CHANGELOG.md", (text) =>
    text.replace("\n## Unreleased\n", `\n## Unreleased\n\n${subject}.\n`),
  );
  await land(subject, "packages/native-session/src/index.ts", (text) => `${text}// ${subject}\n`);
}

async function land(subject: string, path: string, change: (text: string) => string) {
  await edit(path, change);
  push(subject);
}

function push(subject: string): void {
  git(repo, "commit", "--quiet", "--no-verify", "--all", "-m", subject);
  git(repo, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
}

async function edit(path: string, change: (text: string) => string): Promise<void> {
  const text = await readFile(join(repo, path), "utf8");
  await writeFile(join(repo, path), change(text));
}

async function hook(name: string, script: string): Promise<void> {
  await writeFile(join(origin, "hooks", name), `#!/bin/sh\n${script}\n`);
  await chmod(join(origin, "hooks", name), 0o755);
}

async function publishRun(state: "in_progress" | "failure" | "success"): Promise<void> {
  const completed = state !== "in_progress";
  await writeFile(
    join(dir, "runs.json"),
    JSON.stringify([
      {
        databaseId: 1,
        status: completed ? "completed" : state,
        conclusion: completed ? state : "",
        url: runUrl,
      },
    ]),
  );
}

async function publishWhenPushed(tag: string): Promise<void> {
  const deadline = Date.now() + 60 * 60_000;
  while (latestTag("npm-v") !== tag) {
    assert.ok(Date.now() < deadline, `${tag} was never pushed`);
    await Bun.sleep(500);
  }
  network.faults = 1;
  while (network.faults > 0) await Bun.sleep(500);
  await publishFromActions(tag);
}

/** What .github/workflows/publish.yml does: a fresh checkout of the tag, no install, one script. */
async function publishFromActions(tag: string): Promise<void> {
  const checkout = join(dir, `actions-${tag}`);
  git(dir, "clone", "--quiet", "--branch", tag, origin, checkout);
  const child = Bun.spawn(["bun", "scripts/publish-runtime.ts", tag], {
    cwd: checkout,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  assert.equal(code, 0, stderr);
  await publishRun("success");
}

async function serveNpm(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "PUT") {
    const body = publication.parse(await request.json());
    published.set(body.name, [...(published.get(body.name) ?? []), body]);
    return Response.json({ ok: true });
  }
  const file = /^\/tarballs\/(.+)$/u.exec(pathname)?.[1];
  if (file !== undefined) {
    const attachment = [...published.values()]
      .flat()
      .flatMap((item) => Object.entries(item["_attachments"]))
      .find(([name]) => name.replaceAll("/", "-") === file);
    assert.ok(attachment !== undefined, `no published tarball ${file}`);
    return new Response(Buffer.from(attachment[1].data, "base64"));
  }
  if (network.faults > 0) {
    network.faults -= 1;
    return new Response(null, { status: 503 });
  }
  const real = await fetch(`${npm}${pathname}`, {
    headers: { accept: request.headers.get("accept") ?? "*/*" },
  });
  const local = published.get(decodeURIComponent(pathname.slice(1)));
  if (local === undefined || !real.ok)
    return new Response(await real.arrayBuffer(), { status: real.status });
  const packument = z
    .looseObject({ versions: z.record(z.string(), z.unknown()) })
    .parse(await real.json());
  for (const item of local)
    for (const [version, manifest] of Object.entries(item.versions)) {
      const [tarball = ""] = Object.keys(item["_attachments"]);
      packument.versions[version] = {
        ...manifest,
        dist: {
          ...manifest.dist,
          tarball: `http://localhost:${registry.port}/tarballs/${tarball.replaceAll("/", "-")}`,
        },
      };
    }
  return Response.json(packument);
}

interface Outcome {
  code: number;
  output: string;
}

async function release(args: string[], extra: Record<string, string> = {}): Promise<Outcome> {
  const child = Bun.spawn(["bun", "scripts/release.ts", ...args], {
    cwd: repo,
    env: { ...env, ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  await writeFile(pidFile, String(child.pid));
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const output = `${stdout}${stderr}`;
  console.log(output.trimEnd().replaceAll(/^/gmu, "    | "));
  return { code: await child.exited, output };
}

async function refuses(args: string[], reason: RegExp, extra?: Record<string, string>) {
  const { code, output } = await release(args, extra);
  assert.equal(code, 1);
  assert.match(output, reason);
}

async function succeeds(args: string[]): Promise<string> {
  const { code, output } = await release(args);
  assert.equal(code, 0);
  return output;
}

/** `mise run release runtime major` at a terminal, answering its prompt. */
async function inTerminal(answer: string, extra: Record<string, string>): Promise<Outcome> {
  let output = "";
  let answered = false;
  const child = Bun.spawn(["mise", "run", "release", "runtime", "major"], {
    cwd: repo,
    env: { ...env, ...extra },
    terminal: {
      data(terminal, data) {
        output += new TextDecoder().decode(data);
        if (answered || !output.includes("Type ")) return;
        answered = true;
        terminal.write(answer);
      },
    },
  });
  const code = await child.exited;
  console.log(output.trimEnd().replaceAll(/^/gmu, "    | "));
  return { code, output };
}

function originRefs(): string {
  return git(origin, "for-each-ref", "--format=%(objectname) %(refname)")
    .split("\n")
    .toSorted()
    .join("\n");
}

/** Everything a release changes except main, which other people's commits move too. */
function releasedRefs(refs: string): string {
  return refs
    .split("\n")
    .filter((line) => !line.endsWith(" refs/heads/main"))
    .join("\n");
}

function closedLine(tag: string): string {
  return `${git(origin, "rev-parse", `${tag}^{commit}`)} refs/closed/${tag}`;
}

function latestTag(prefix: string): string {
  return newest(origin, prefix);
}

function newest(where: string, prefix: string): string {
  const [tag] = git(where, "tag", "--list", `${prefix}[0-9]*`, "--sort=-v:refname").split("\n");
  assert.ok(tag !== undefined && tag !== "", `no ${prefix} tag`);
  return tag;
}

function bump(tag: string, prefix: string): string {
  const version = tag.slice(prefix.length);
  return `${prefix}${version.replace(/\d+$/u, (patch) => String(Number(patch) + 1))}`;
}

function git(cwd: string, ...args: string[]): string {
  return sh(["git", ...args], cwd).trim();
}

function sh(argv: string[], cwd: string): string {
  const child = Bun.spawnSync(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${child.stderr.toString()}`);
  return child.stdout.toString();
}

function log(message: string): void {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`);
}

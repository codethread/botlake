// Run: bun scripts/plugin-release-smoke.ts — exercises the plugin-release workflow end to end in a disposable lake.
//
// A private supervisor runs a lake inside a disposable clone of this checkout's HEAD, whose origin is a
// disposable bare repository with no dist-plugins branch, so pushes never touch the real remote. The Mail
// minimum gate reads the real npm registry. HEAD must carry the plugin version it releases.
//
// Paths covered: main without the version exhausts its gate back to preparation; an unpublished Mail minimum
// exhausts into its fix task and retry re-gates main; not-approved returns to preparation; a rejected push leaves
// origin and every local ref untouched and a rerun creates dist-plugins; a repeat publish refuses the existing tag;
// the run completes on the released gate. Afterwards a second release chains onto dist-plugins and a tag whose tree
// differs from its source build fails the released check.
import assert from "node:assert/strict";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { source, system } from "../tests/blackbox/fixtures/system.ts";

const runView = z.object({
  run: z.object({ id: z.string(), status: z.string() }),
  tasks: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
});
const verdict = z.object({
  ok: z.boolean(),
  message: z.string(),
  evidence: z.record(z.string(), z.unknown()).optional(),
});
const clientPath = "plugins/mail/client.ts";

const host = await system();
try {
  const origin = join(host.dir, "origin.git");
  const repo = join(host.dir, "repo");
  sh(["git", "init", "--quiet", "--bare", origin], host.dir);
  sh(["git", "push", "--quiet", origin, "HEAD:refs/heads/main"], source);
  sh(["git", "clone", "--quiet", "--branch", "main", origin, repo], host.dir);
  sh(["git", "config", "user.email", "smoke@example.invalid"], origin);
  sh(["git", "config", "user.name", "Plugin release smoke"], origin);
  sh(["git", "config", "user.email", "smoke@example.invalid"], repo);
  sh(["git", "config", "user.name", "Plugin release smoke"], repo);
  const version = z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(join(repo, "plugins/mail/package.json"), "utf8"))).version;
  const previous = "0.0.1";
  const minimum = /MIN_MAIL_VERSION = "([^"]+)"/u.exec(
    await readFile(join(repo, clientPath), "utf8"),
  )?.[1];
  assert.ok(minimum !== undefined && previous !== version);

  // Main starts behind: an older plugin version and a Mail minimum npm has never served.
  const release = (args: string[]) => {
    const child = Bun.spawnSync([process.execPath, "scripts/plugin-release.ts", ...args], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.ok(child.exitCode === 0 || child.exitCode === 1, child.stderr.toString());
    return verdict.parse(JSON.parse(child.stdout.toString()));
  };
  assert.ok(release(["bump", previous]).ok);
  await setMinimum("99.0.0");
  land(`chore: start the smoke behind on ${previous}`);

  // Select only what the workflow needs so no agents or cron jobs start in the disposable lake.
  await writeFile(
    join(repo, ".botlake/lake.ts"),
    `import { createLake } from "@botlake/core";
import { work } from "@botlake/extension-ct-config";
import { packageExtensions } from "./src/package-extensions.ts";
import references from "./src/references.ts";
import workflow from "./src/workflow.ts";
export const lake = createLake({
  name: "plugin-release-smoke",
  extensions: [packageExtensions.batteries, packageExtensions.identity, references, work, workflow],
});
`,
  );
  sh([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], repo);
  await host.botlake(["lake", "start", "--workspace", repo]);
  const cli = (args: string[], ok = true) => host.cli(["--workspace", repo, ...args], ok);
  const show = async (run: string) => runView.parse(await cli(["workflow", "show", run]));

  assert.match(
    String(
      await cli(
        ["workflow", "start", "plugin-release", "--input", JSON.stringify({ version })],
        false,
      ),
    ),
    /approval/u,
  );
  const run = runView.parse(
    await cli([
      "workflow",
      "start",
      "plugin-release",
      "--input",
      JSON.stringify({ version, approval: "ask" }),
    ]),
  ).run.id;

  log("main without the version returns to preparation");
  const prepare1 = await waitForTask(run, "Put the plugin version on main", 3 * 60_000);
  await cli(["workflow", "complete", prepare1, "prepared"]);
  const prepare2 = await waitForTask(run, "Put the plugin version on main", 3 * 60_000, [prepare1]);
  assert.match(await description(prepare2), new RegExp(`carries plugins ${previous}`, "u"));
  assert.ok(release(["bump", version]).ok);
  land(`chore(plugins): release plugins ${version}`);
  await cli(["workflow", "complete", prepare2, "prepared"]);

  log("an unpublished Mail minimum blocks the release");
  const mailTask = await waitForTask(run, "Publish the Mail version the plugin needs", 6 * 60_000);
  assert.match(await description(mailTask), /needs Mail 99\.0\.0, which npm does not serve/u);
  const blocked = sh(["git", "rev-parse", "HEAD"], repo).trim();
  await setMinimum(minimum);
  land("fix: restore the published Mail minimum");
  const gated = sh(["git", "rev-parse", "HEAD"], repo).trim();
  assert.match(release(["publish", version, "--commit", blocked]).message, /needs Mail 99\.0\.0/u);
  await cli(["workflow", "complete", mailTask, "retry"]);

  log("not approved returns to preparation");
  const approve1 = await waitForTask(run, "Approve releasing the plugins", 4 * 60_000);
  assert.match(await description(approve1), new RegExp(gated, "u"));
  await cli([
    "workflow",
    "complete",
    approve1,
    "not-approved",
    "--data",
    JSON.stringify({ reason: "Smoke renewal" }),
  ]);
  const prepare3 = await waitForTask(run, "Put the plugin version on main", 60_000, [
    prepare1,
    prepare2,
  ]);
  assert.match(await description(prepare3), /Not approved: Smoke renewal/u);
  await cli(["workflow", "complete", prepare3, "prepared"]);
  const approve2 = await waitForTask(run, "Approve releasing the plugins", 4 * 60_000, [approve1]);
  await cli(["workflow", "complete", approve2, "approved"]);

  log("a rejected push changes nothing and a rerun creates dist-plugins");
  const publish = await waitForTask(run, "Push the plugin release", 60_000);
  const command = /`bun scripts\/plugin-release\.ts (publish [^`]+)`/u
    .exec(await description(publish))?.[1]
    ?.split(" ");
  assert.deepEqual(command, ["publish", version, "--commit", gated]);
  const hook = join(origin, "hooks/update");
  await writeFile(
    hook,
    "#!/bin/sh\ncase $1 in refs/tags/*) echo 'smoke: rejected tag' >&2; exit 1;; esac\n",
  );
  await chmod(hook, 0o755);
  const before = localState();
  const rejected = release(command);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /smoke: rejected/u);
  assert.equal(originRefs(), sh(["git", "rev-parse", "refs/heads/main"], origin).trim());
  assert.equal(localState(), before);
  await rm(hook);
  assert.ok(release(command).ok);
  assert.equal(localState(), before);
  const repeat = release(command);
  assert.match(repeat.message, /already has/u);
  assert.equal(repeat.evidence?.["failure"], "released");
  const root = sh(["git", "rev-list", "--parents", "-n1", "refs/heads/dist-plugins"], origin);
  assert.equal(root.trim().split(" ").length, 1, "the first release is the branch's root commit");
  await cli(["workflow", "complete", publish, "published"]);

  log("released gate");
  const deadline = Date.now() + 5 * 60_000;
  while ((await show(run)).run.status !== "complete") {
    assert.ok(Date.now() < deadline, JSON.stringify(await show(run)));
    await Bun.sleep(2_000);
  }

  log("dist-plugins holds exactly the release build");
  const tree = sh(["git", "ls-tree", "-r", "--name-only", `plugins-v${version}`], origin);
  assert.ok(tree.split("\n").includes("package.json"));
  assert.match(
    sh(["git", "show", `plugins-v${version}:botlake-mail/.claude-plugin/plugin.json`], origin),
    new RegExp(`"version": "${version.replaceAll(".", "\\.")}"`, "u"),
  );
  for (const object of [
    ["tag", `plugins-v${version}`],
    ["commit", "refs/heads/dist-plugins"],
  ]) {
    assert.ok(
      sh(["git", "cat-file", ...object], origin).endsWith(
        `Source-Commit: ${gated}\nMail-Minimum: ${minimum}\n`,
      ),
    );
  }
  const decoded = join(host.dir, "decoded");
  sh(["git", "clone", "--quiet", "--branch", `plugins-v${version}`, origin, decoded], host.dir);
  const rebuilt = join(host.dir, "rebuilt");
  sh([process.execPath, "scripts/plugins.ts", rebuilt, "--release"], repo);
  sh(["diff", "-r", "--exclude=.git", decoded, rebuilt], host.dir);

  log("a second release chains onto dist-plugins; a tampered tag fails the released check");
  const next = version.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
  assert.ok(release(["bump", next]).ok);
  land(`chore(plugins): release plugins ${next}`);
  assert.ok(release(["unreleased", next]).ok);
  assert.ok(
    release(["publish", next, "--commit", sh(["git", "rev-parse", "HEAD"], repo).trim()]).ok,
  );
  assert.ok(release(["released", next]).ok);
  assert.equal(sh(["git", "rev-list", "--count", "refs/heads/dist-plugins"], origin).trim(), "2");
  const forged = version.replace(/\d+$/u, (patch) => String(Number(patch) + 2));
  assert.ok(release(["bump", forged]).ok);
  land(`chore(plugins): release plugins ${forged}`);
  const forgedSource = sh(["git", "rev-parse", "HEAD"], repo).trim();
  forgeRelease(forged, forgedSource);
  sh(
    [
      "git",
      "tag",
      "-f",
      "-a",
      `plugins-v${forged}`,
      "-m",
      `plugins ${forged}\n\nSource-Commit: ${forgedSource}\nMail-Minimum: 99.0.0`,
      "refs/heads/dist-plugins",
    ],
    origin,
  );
  assert.match(release(["released", forged]).message, /incorrect provenance/u);
  sh(
    [
      "git",
      "tag",
      "-f",
      "-a",
      `plugins-v${forged}`,
      "-m",
      `plugins ${forged}\n\nSource-Commit: ${forgedSource}\nMail-Minimum: ${minimum}`,
      "refs/heads/dist-plugins",
    ],
    origin,
  );
  assert.match(release(["released", forged]).message, /differs from rebuilding/u);
  log(`run ${run} complete`);

  async function setMinimum(value: string): Promise<void> {
    const path = join(repo, clientPath);
    const text = await readFile(path, "utf8");
    await writeFile(
      path,
      text.replace(/MIN_MAIL_VERSION = "[^"]+"/u, `MIN_MAIL_VERSION = "${value}"`),
    );
  }

  /** Stand in for landing on main: commit and push straight to the disposable origin. */
  function land(message: string): void {
    sh([process.execPath, "install", "--ignore-scripts"], repo);
    sh(["git", "commit", "--quiet", "-m", message, "--", "plugins", "bun.lock"], repo);
    sh(["git", "push", "--quiet", "origin", "main"], repo);
  }

  /** All local refs, the index and the worktree. */
  function localState(): string {
    return [
      sh(["git", "for-each-ref", "--format=%(refname) %(objectname)"], repo),
      sh(["git", "status", "--porcelain"], repo),
      sh(["git", "rev-parse", "HEAD"], repo),
    ].join("\n");
  }

  function originRefs(): string {
    return sh(["git", "for-each-ref", "--format=%(objectname)"], origin).trim();
  }

  /** Push a dist-plugins commit with one file changed and tag it as built from the source commit. */
  function forgeRelease(target: string, commit: string): void {
    const head = sh(["git", "rev-parse", "refs/heads/dist-plugins"], origin).trim();
    const index = join(host.dir, "forged-index");
    const env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_COMMITTER_NAME: "Forger",
      GIT_COMMITTER_EMAIL: "forger@example.invalid",
      GIT_AUTHOR_NAME: "Forger",
      GIT_AUTHOR_EMAIL: "forger@example.invalid",
    };
    const git = (args: string[], stdin?: string) => {
      const child = Bun.spawnSync(["git", ...args], {
        cwd: origin,
        env,
        stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
        stdout: "pipe",
        stderr: "pipe",
      });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      return child.stdout.toString().trim();
    };
    git(["read-tree", head]);
    const blob = git(["hash-object", "-w", "--stdin"], "forged\n");
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},botlake-mail/README.md`]);
    const message = `plugins ${target}\n\nSource-Commit: ${commit}\nMail-Minimum: ${minimum}\n`;
    const forgedCommit = git(["commit-tree", git(["write-tree"]), "-p", head, "-m", message]);
    git(["update-ref", "refs/heads/dist-plugins", forgedCommit]);
    git(["tag", "-a", `plugins-v${target}`, "-m", message, forgedCommit]);
  }

  async function description(task: string): Promise<string> {
    return z
      .object({ item: z.object({ description: z.string() }) })
      .parse(await cli(["work", "show", task, "--show-description"])).item.description;
  }

  async function waitForTask(
    runId: string,
    title: string,
    timeoutMs: number,
    previousTasks: string[] = [],
  ): Promise<string> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const found = (await show(runId)).tasks.find(
        (task) => task.title === title && !previousTasks.includes(task.id),
      );
      if (found !== undefined) return found.id;
      await Bun.sleep(2_000);
    }
    throw new Error(
      `Timed out waiting for ${title}: ${JSON.stringify(await cli(["workflow", "show", runId]))}`,
    );
  }
} finally {
  await host.close();
}

function sh(argv: string[], cwd: string): string {
  const child = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${child.stderr.toString()}`);
  return child.stdout.toString();
}

function log(message: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

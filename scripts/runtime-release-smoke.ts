// Run: bun scripts/runtime-release-smoke.ts — exercises the runtime-release workflow end to end in a disposable lake.
//
// A private supervisor runs a lake inside a disposable clone of this checkout's HEAD, whose origin is a
// disposable bare repository, so landing and tagging never touch the real remote. npm is only read:
// the access, unpublished and main-open probes query the real registry, the smoke never publishes,
// and it clears the published gate as an actor. Requires NPM_TOKEN; HEAD must carry an unreleased version.
//
// Paths covered: missing NPM_TOKEN exhausts the access gate into the HITL fix task, then a lake restart with
// the token passes; a tampered archive gets an unsound candidate verdict back to preparation; the candidate
// gate reports the detached verifier's phase while it runs; not-approved returns to preparation and the
// re-gated candidate (reusing its passed verification) needs fresh approval; publish classifies a changed
// digest and a different credential, and the access command re-proves NPM_TOKEN into a fresh publish task;
// the published gate labels an unpublished set; tag finds the landed commit; the final gate clears only
// after the tag and exactly the next patch, as printed in its task, reach origin.
import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { source, system } from "../tests/blackbox/fixtures/system.ts";

const token = process.env["NPM_TOKEN"];
assert.ok(
  token !== undefined && token !== "",
  "Set NPM_TOKEN; the smoke reads npm but never publishes",
);
delete process.env["NPM_TOKEN"];

const runView = z.object({
  run: z.object({ id: z.string(), status: z.string() }),
  tasks: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
  gates: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: z
          .object({ status: z.string(), last: z.object({ message: z.string() }).optional() })
          .loose(),
      }),
    )
    .default([]),
});
const verdict = z.object({
  ok: z.boolean(),
  message: z.string(),
  evidence: z.record(z.string(), z.unknown()).optional(),
});

const host = await system();
let supervisor: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
try {
  const origin = join(host.dir, "origin.git");
  const repo = join(host.dir, "repo");
  sh(["git", "clone", "--quiet", "--bare", source, origin], host.dir);
  sh(
    [
      "git",
      "--git-dir",
      origin,
      "update-ref",
      "refs/heads/main",
      sh(["git", "rev-parse", "HEAD"], source).trim(),
    ],
    host.dir,
  );
  sh(["git", "clone", "--quiet", "--branch", "main", origin, repo], host.dir);
  sh(["git", "config", "user.email", "smoke@example.invalid"], repo);
  sh(["git", "config", "user.name", "Release smoke"], repo);
  const released = manifestVersion(
    await readFile(join(repo, "packages/core/package.json"), "utf8"),
  );
  assert.match(
    await readFile(join(repo, "CHANGELOG.md"), "utf8"),
    new RegExp(`^## ${released} — Unreleased$`, "mu"),
  );

  // Select only what the workflow needs so no agents or cron jobs start in the disposable lake.
  await writeFile(
    join(repo, ".botlake/lake.ts"),
    `import { createLake } from "@botlake/core";
import { work } from "@botlake/extension-ct-config";
import { packageExtensions } from "./src/package-extensions.ts";
import references from "./src/references.ts";
import workflow from "./src/workflow.ts";
export const lake = createLake({
  name: "runtime-release-smoke",
  extensions: [packageExtensions.batteries, packageExtensions.identity, references, work, workflow],
});
`,
  );
  sh([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], repo);
  await host.botlake(["lake", "start", "--workspace", repo]);
  const cli = (args: string[], ok = true) => host.cli(["--workspace", repo, ...args], ok);
  const show = async (run: string) => runView.parse(await cli(["workflow", "show", run]));
  const release = (args: string[], cwd = repo) => {
    const child = Bun.spawnSync([process.execPath, "scripts/release.ts", ...args], {
      cwd,
      env: { ...process.env, NPM_TOKEN: token },
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.ok(child.exitCode === 0 || child.exitCode === 1, child.stderr.toString());
    return verdict.parse(JSON.parse(child.stdout.toString()));
  };

  const catalog = z.array(z.object({ name: z.string() })).parse(await cli(["workflow", "catalog"]));
  assert.ok(catalog.some(({ name }) => name === "runtime-release"));
  assert.match(
    String(
      await cli(
        ["workflow", "start", "runtime-release", "--input", JSON.stringify({ version: released })],
        false,
      ),
    ),
    /approval/u,
  );
  const started = runView.parse(
    await cli([
      "workflow",
      "start",
      "runtime-release",
      "--input",
      JSON.stringify({ version: released, approval: "ask" }),
    ]),
  );
  const run = started.run.id;

  log("access gate without NPM_TOKEN");
  const fixAccess = await waitForTask(run, "Fix npm publish access", 6 * 60_000);
  const fixDetail = z
    .object({
      item: z.object({
        audience: z.string(),
        assignee: z.string().nullable(),
        description: z.string(),
      }),
    })
    .parse(await cli(["work", "show", fixAccess, "--show-description"]));
  assert.equal(fixDetail.item.audience, "HITL");
  assert.match(fixDetail.item.description, /NPM_TOKEN is not set/u);

  log("restart the lake with NPM_TOKEN and retry");
  await host.stopSupervisor();
  supervisor = Bun.spawn([host.botlakeBin, "start"], {
    env: { ...host.env, NPM_TOKEN: token },
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitForReady(supervisor.stdout);
  await host.botlake(["lake", "start", "--workspace", repo]);
  await cli(["workflow", "complete", fixAccess, "retry"]);

  log("prepare a tampered candidate");
  const prepare1 = await waitForTask(run, "Prepare the release candidate", 5 * 60_000);
  sh(["git", "switch", "--quiet", "-c", `release/runtime-${released}`], repo);
  await retitleChangelog(repo, released, "Release workflow smoke");
  sh(["git", "commit", "--quiet", "-am", `chore(release): prepare runtime ${released}`], repo);
  const candidateCommit = sh(["git", "rev-parse", "HEAD"], repo).trim();
  assert.ok(release(["pack", released]).ok);
  const evidence = join(repo, ".worktrees/.release-artifacts", released);
  await appendFile(join(evidence, `botlake-extension-mail-${released}.tgz`), "tampered");
  await prepared(prepare1, candidateCommit);

  log("tampered candidate returns to preparation");
  const prepare2 = await waitForTask(run, "Prepare the release candidate", 5 * 60_000, prepare1);
  assert.match(await description(prepare2), /differs from packing/u);
  assert.match(
    await description(prepare2),
    /qlock exec --lock \/tmp\/agent-cpu\.lock -w 1800 -- bun run check/u,
  );
  assert.ok(release(["pack", released]).ok);
  await prepared(prepare2, candidateCommit);

  log("candidate gate reports the verifier phase");
  const progress = await waitForGateMessage(
    run,
    "Candidate verdict for its exact commit",
    /^Packed verification of [0-9a-f]{7}: (installing dependencies|queued for \/tmp\/agent-cpu\.lock|running the verifier) for \d/u,
    5 * 60_000,
  );
  log(progress);

  log("not approved returns to preparation");
  const approve1 = await waitForTask(run, "Approve publishing the candidate", 30 * 60_000);
  assert.match(await description(approve1), new RegExp(candidateCommit, "u"));
  await cli([
    "workflow",
    "complete",
    approve1,
    "not-approved",
    "--data",
    JSON.stringify({ reason: "Smoke renewal" }),
  ]);
  const prepare3 = await waitForTask(run, "Prepare the release candidate", 60_000, prepare2);
  await prepared(prepare3, candidateCommit);
  const approve2 = await waitForTask(
    run,
    "Approve publishing the candidate",
    30 * 60_000,
    approve1,
  );
  await cli(["workflow", "complete", approve2, "approved"]);

  log("publish classifies changed evidence and other credentials");
  const publish1 = await waitForTask(run, "Publish the gated archives", 60_000);
  const command = await publishCommand(publish1);
  const digest = command[command.indexOf("--digest") + 1] ?? "";
  const credential = command[command.indexOf("--credential") + 1] ?? "";
  const changed = release([
    ...command.slice(0, 2),
    "--digest",
    "0".repeat(16),
    "--credential",
    "x",
  ]);
  assert.match(changed.message, /re-gate/u);
  assert.equal(changed.evidence?.["failure"], "evidence-changed");
  const other = release([...command.slice(0, 2), "--digest", digest, "--credential", "other"]);
  assert.match(other.message, /not the credential/u);
  assert.equal(other.evidence?.["failure"], "credential");

  log("access re-proves NPM_TOKEN into a fresh publish task");
  await cli(["workflow", "complete", publish1, "access"]);
  const publish2 = await waitForTask(run, "Publish the gated archives", 5 * 60_000, publish1);
  assert.deepEqual(await publishCommand(publish2), command);
  assert.equal(command[command.indexOf("--credential") + 1], credential);
  await cli(["workflow", "complete", publish2, "published"]);
  await waitForGateMessage(
    run,
    "npm serves the full release",
    /^Nothing was published from this evidence yet: npm lists 0\/\d+/u,
    3 * 60_000,
  );
  const publishedGate = await waitForGate(run, "npm serves the full release", 60_000);
  await cli(["gate", "clear", publishedGate, "--reason", "Smoke: publication is simulated"]);

  log("land, tag and open the next version");
  const land = await waitForTask(run, "Land the release and tag it", 60_000);
  sh(["git", "switch", "--quiet", "main"], repo);
  sh(["git", "merge", "--quiet", "--squash", `release/runtime-${released}`], repo);
  sh(["git", "commit", "--quiet", "-m", `chore(release): release runtime ${released}`], repo);
  sh(["git", "push", "--quiet", "origin", "main"], repo);
  assert.match(
    await description(land),
    new RegExp(`bun scripts/release\\.ts tag ${released}`, "u"),
  );
  const tagged = release(["tag", released]);
  assert.ok(tagged.ok, tagged.message);
  assert.equal(tagged.evidence?.["landed"], sh(["git", "rev-parse", "HEAD"], repo).trim());
  assert.ok(release(["tag", released]).ok, "tag is idempotent");
  await cli(["workflow", "complete", land, "landed"]);
  const openNext = await waitForTask(run, "Open the next version on main", 60_000);
  const next = released.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
  assert.match(
    await description(openNext),
    new RegExp(`requires exactly ${next.replaceAll(".", "\\.")}`, "u"),
  );
  assert.ok(release(["bump", next]).ok);
  sh([process.execPath, "install", "--ignore-scripts"], repo);
  const changelog = await readFile(join(repo, "CHANGELOG.md"), "utf8");
  await writeFile(
    join(repo, "CHANGELOG.md"),
    changelog.replace(`## ${released} —`, `## ${next} — Unreleased\n\n## ${released} —`),
  );
  sh(["git", "commit", "--quiet", "-am", `chore(release): open runtime ${next}`], repo);
  sh(["git", "push", "--quiet", "origin", "main"], repo);
  await cli(["workflow", "complete", openNext, "opened"]);

  log("final gate");
  const deadline = Date.now() + 3 * 60_000;
  while ((await show(run)).run.status !== "complete") {
    assert.ok(Date.now() < deadline, JSON.stringify(await show(run)));
    await Bun.sleep(2_000);
  }
  log(`run ${run} complete`);

  async function prepared(task: string, commit: string): Promise<void> {
    const detail = z
      .object({ item: z.object({ acceptanceCriteria: z.array(z.object({ id: z.string() })) }) })
      .parse(await cli(["work", "show", task, "--show-criteria"]));
    for (const { id } of detail.item.acceptanceCriteria)
      await cli([
        "work",
        "criterion",
        "resolve",
        task,
        id,
        "Smoke candidate packed at the branch head",
      ]);
    await cli(["workflow", "complete", task, "prepared", "--data", JSON.stringify({ commit })]);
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
    previous?: string,
  ): Promise<string> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const found = (await show(runId)).tasks.find(
        (task) => task.title === title && task.id !== previous,
      );
      if (found !== undefined) return found.id;
      await Bun.sleep(2_000);
    }
    throw new Error(
      `Timed out waiting for ${title}: ${JSON.stringify(await cli(["workflow", "show", runId]))}`,
    );
  }

  async function publishCommand(task: string): Promise<string[]> {
    const found = /`bun scripts\/release\.ts (publish [^`]+)`/u.exec(await description(task))?.[1];
    assert.ok(found !== undefined);
    return found.split(" ");
  }

  async function waitForGateMessage(
    runId: string,
    title: string,
    pattern: RegExp,
    timeoutMs: number,
  ): Promise<string> {
    const until = Date.now() + timeoutMs;
    let seen = "";
    while (Date.now() < until) {
      seen =
        (await show(runId)).gates.find((gate) => gate.title === title)?.status.last?.message ??
        seen;
      if (pattern.test(seen)) return seen;
      await Bun.sleep(2_000);
    }
    throw new Error(`Timed out waiting for gate ${title} to report ${pattern}; last saw ${seen}`);
  }

  async function waitForGate(runId: string, title: string, timeoutMs: number): Promise<string> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const found = (await show(runId)).gates.find((gate) => gate.title === title);
      if (found !== undefined) return found.id;
      await Bun.sleep(2_000);
    }
    throw new Error(`Timed out waiting for gate ${title}`);
  }
} finally {
  if (supervisor !== undefined) {
    Bun.spawnSync([host.botlakeBin, "stop"], { env: host.env });
    await supervisor.exited;
  }
  await host.close();
}

async function retitleChangelog(repo: string, version: string, title: string): Promise<void> {
  const path = join(repo, "CHANGELOG.md");
  const text = await readFile(path, "utf8");
  await writeFile(
    path,
    text.replace(`## ${version} — Unreleased`, `## ${version} — ${title}\n\nSmoke release entry.`),
  );
}

function manifestVersion(text: string): string {
  return z.object({ version: z.string() }).parse(JSON.parse(text)).version;
}

async function waitForReady(stdout: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  assert.match(new TextDecoder().decode(first.value), /"ready":true/u);
}

function sh(argv: string[], cwd: string): string {
  const child = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${child.stderr.toString()}`);
  return child.stdout.toString();
}

function log(message: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

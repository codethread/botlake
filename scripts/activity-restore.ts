// From the repo root, run mise exec -- bun scripts/activity-restore.ts
// Set ACTIVITY_RESTORE_SCRATCH to a short private directory for socket paths.
// Rebuilds the archived legacy source and retains synthetic recovery evidence there.

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { source, startFixtureSupervisor, system } from "../tests/blackbox/fixtures/system.ts";

const baseline = "8482e28484c10ef55e60d138ae5af7dbc6e2ca88";
const extensions = ["identity", "flags", "agents", "work", "mail"];
const actor = "restore-trial";
const inputText = "legacy synthetic input ☃";
const errorText = "legacy synthetic error 🧪";
const id = z.string();
const eventId = z.int().positive();
const event = z.object({
  sequence: eventId,
  at: z.int(),
  kind: z.string(),
  callId: z.string().nullable(),
  summary: z.string(),
  outcome: z.string().nullable(),
  truncated: z.boolean(),
});
const candidateEvent = event.extend({
  text: z.object({
    state: z.string(),
    reason: z.string().nullable(),
    offeredBytes: z.int().nullable(),
    capturedBytes: z.int(),
  }),
});
const detail = z.object({
  status: z.literal("found"),
  event: candidateEvent,
  body: z
    .object({
      parts: z.tuple([z.object({ part: z.literal("whole"), text: z.string() })]),
      nextOffset: z.null(),
      omittedBytes: z.literal(0),
    })
    .nullable(),
});
const totalsReply = z.object({
  events: z.array(
    z.object({ day: z.int(), events: z.int(), capturedBytes: z.int(), gaps: z.int() }).loose(),
  ),
  usage: z.tuple([]),
  nextCursor: z.null(),
});
const searchReply = z.object({
  events: z.array(candidateEvent),
  complete: z.boolean(),
  omissions: z.array(z.object({ reason: z.string(), count: z.int() })),
});
const origin = z.object({ name: z.string(), source: z.string(), version: z.string() }).loose();
const member = z
  .object({ path: z.string(), name: z.string(), coreVersion: z.string(), lakeWireVersion: z.int() })
  .loose();
const lakeInfo = member.extend({ configPath: z.string(), extensions: z.array(origin) });
const version = z.object({
  cli_build_id: z.string(),
  cli_version: z.string(),
  protocol_version: z.int(),
});
const hostStatus = z
  .object({ pid: z.int(), home: z.string(), supervisorBuildId: z.string() })
  .loose();
const inspect = z
  .object({
    memberCount: z.int(),
    membersOmitted: z.literal(0),
    members: z.array(z.object({ path: z.string(), state: z.literal("ready") }).loose()),
    invocations: z.object({ inFlight: z.literal(0) }).loose(),
    custody: z.object({ activeProcesses: z.literal(0), faultedWorkspaces: z.literal(0) }).loose(),
  })
  .loose();
const workReply = z.object({ item: z.object({ id, title: z.string() }) });
const mailReply = z.object({
  id,
  subject: z.string(),
  body: z.string(),
  about: z.array(id),
  status: z.literal("sent"),
});
const created = z.object({ id });
const nativeReply = z.object({ runId: id });
const migrationReply = z.object({
  ok: z.literal(true),
  data: z
    .object({
      backup: z.string(),
      textDirectory: z.string(),
      events: z.int(),
      gaps: z.int(),
      rollbackLosesPostSwitchWrites: z.literal(true),
      verifiedDays: z.array(
        z.object({ day: z.string(), texts: z.int(), capturedBytes: z.int(), storedBytes: z.int() }),
      ),
    })
    .loose(),
});

async function runTrial() {
  const scratch = realpathSync(z.string().parse(process.env["ACTIVITY_RESTORE_SCRATCH"]));
  const base = mkdtempSync(join(scratch, "r-"));
  const installHome = join(base, "install-home");
  mkdirSync(installHome, { mode: 0o700 });
  const build = process.env["BOTLAKE_TEST_BUILD_BIN"];
  const path = `${dirname(process.execPath)}:/usr/bin:/bin`;
  // Set the environment before system() captures it and launches the package installers.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, { HOME: installHome, TMPDIR: base, PATH: path });
  if (build !== undefined) process.env["BOTLAKE_TEST_BUILD_BIN"] = realpathSync(build);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["/usr/bin/git", ...args], { cwd: source });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const revision = git("rev-parse", "HEAD");
  const packageChanges = git(
    "status",
    "--porcelain",
    "--",
    "packages",
    "extensions",
    "plugins",
    "cli",
    "bun.lock",
    "scripts/activity-migrate.ts",
  );
  report("candidate-source", { revision, packageChanges, evidence: base });

  const host = await system();
  try {
    const root = realpathSync(host.dir);
    const workspace = await host.workspace(
      "restore",
      extensions.map((name) => `@botlake/extension-${name}`),
    );
    assert.equal(workspace, realpathSync(workspace));
    const config = join(workspace, ".botlake");
    chmodSync(workspace, 0o700);
    chmodSync(config, 0o700);
    const database = join(config, "world.db");
    const textDirectory = `${database}.text`;
    const lakeModule = join(config, "lake.ts");
    const manifest = join(config, "package.json");
    const packedManifest = readFileSync(manifest);
    const imports = extensions
      .filter((name) => name !== "agents")
      .map((name) => `import ${name} from "@botlake/extension-${name}";`)
      .join("\n");
    const lakeConfig = (agents: string, selected: string) =>
      `${imports}\n${agents}\nimport { createLake } from "@botlake/core";\nexport const lake = createLake({name:"restore",extensions:[identity,flags,${selected},work,mail]});\n`;
    const packedConfig = lakeConfig(
      'import { agents } from "@botlake/extension-agents";',
      "agents({activity:{removal:false}})",
    );
    const packedLake = (op: string) => host.botlake(["lake", op, "--workspace", workspace]);
    const packedCli = (...args: string[]) =>
      host.cli(["--workspace", workspace, "--identity", actor, ...args]);
    const candidateVersion = version.parse(await host.botlake(["--version"]));
    const candidateBl = version.parse(await host.cli(["--version"]));
    assert.deepEqual(candidateVersion, candidateBl);
    report("candidate-build", candidateVersion);

    // Probe the packaged interface without starting Agents on a legacy world.
    writeFileSync(lakeModule, packedConfig);
    await packedLake("start");
    const packedProvenance = await verifyPackages(
      lakeInfo.parse(await packedLake("info")),
      workspace,
      (name) => join(workspace, "node_modules/@botlake", name),
    );
    report("packed-provenance", {
      ...packedProvenance,
      removal: false,
      tarballs: Object.fromEntries(
        Object.entries(host.packages).map(([name, file]) => [name, sha256(new URL(file).pathname)]),
      ),
    });
    await discover(
      packedCli,
      ...["list", "search", "show", "totals", "status"].map((op) => ["agent", "activity", op]),
      ["agent", "native"],
    );
    await packedLake("stop");
    assert.deepEqual(z.array(member).parse(await host.botlake(["lake", "list"])), []);
    // This empty probe isn't the fixture being migrated.
    const probe = join(root, "packed-probe");
    mkdirSync(probe, { mode: 0o700 });
    displace(database, probe, true);

    const legacySource = join(root, "legacy-source");
    const legacyHome = join(root, "legacy-home");
    // Leave room for the Unix socket name even under a long agent scratch path.
    const legacyHost = join(root, "h");
    const legacyTmp = join(root, "legacy-tmp");
    for (const dir of [legacySource, legacyHome, legacyHost, legacyTmp])
      mkdirSync(dir, { mode: 0o700 });
    const legacyEnv = {
      HOME: legacyHome,
      BL_HOME: legacyHost,
      TMPDIR: legacyTmp,
      PATH: path,
      BL_ERROR_FORMAT: "json",
    };
    const archive = join(root, "legacy.tar");
    git("archive", "--format=tar", `--output=${archive}`, baseline);
    const extracted = Bun.spawnSync(["/usr/bin/tar", "-xf", archive, "-C", legacySource], {
      env: legacyEnv,
    });
    assert.equal(extracted.exitCode, 0, extracted.stderr.toString());
    const installed = Bun.spawnSync(
      [
        process.execPath,
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--linker",
        "isolated",
      ],
      { cwd: legacySource, env: legacyEnv },
    );
    assert.equal(installed.exitCode, 0, installed.stderr.toString());

    const legacyModules = join(config, "node_modules");
    mkdirSync(join(legacyModules, "@botlake"), { recursive: true });
    const legacyPackage = (name: string) =>
      join(
        legacySource,
        name === "core" ? "packages/core" : `extensions/${name.slice("extension-".length)}`,
      );
    const legacyPackages = ["core", ...extensions.map((name) => `extension-${name}`)];
    for (const name of legacyPackages)
      symlinkSync(legacyPackage(name), join(legacyModules, "@botlake", name));
    const legacyManifest = JSON.stringify({
      private: true,
      type: "module",
      dependencies: Object.fromEntries(
        legacyPackages.map((name) => [`@botlake/${name}`, `link:${legacyPackage(name)}`]),
      ),
    });
    const legacyConfig = lakeConfig('import agents from "@botlake/extension-agents";', "agents");
    writeFileSync(manifest, legacyManifest);
    writeFileSync(lakeModule, legacyConfig);
    const admin = async (args: string[], signal?: AbortSignal): Promise<unknown> => {
      const child = Bun.spawn([host.botlakeBin, ...args], {
        cwd: root,
        env: legacyEnv,
        ...(signal === undefined ? {} : { signal }),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      assert.equal(code, 0, `legacy botlake ${args.join(" ")}: ${stderr}`);
      return JSON.parse(stdout);
    };
    const legacyLake = (op: string) => admin(["lake", op, "--workspace", workspace]);
    const legacyBl = (args: string[], ok: boolean): unknown => {
      const child = Bun.spawnSync(
        [host.blBin, "--workspace", workspace, "--identity", actor, ...args],
        { cwd: root, env: legacyEnv },
      );
      assert.equal(
        child.exitCode,
        ok ? 0 : 1,
        `legacy bl ${args.join(" ")}: ${child.stderr.toString()}`,
      );
      return JSON.parse((ok ? child.stdout : child.stderr).toString());
    };
    const legacyCli: Cli = async (...args) => legacyBl(args, true);
    const legacy = await startFixtureSupervisor(
      host.botlakeBin,
      legacyEnv,
      join(base, "legacy-supervisor.log"),
      admin,
    );
    try {
      const ownHost = hostStatus.parse(await admin(["status"]));
      await legacy.assertTarget(ownHost);
      await legacyLake("start");
      const oldInfo = lakeInfo.parse(await legacyLake("info"));
      const oldProvenance = await verifyPackages(oldInfo, workspace, legacyPackage);
      report("legacy-provenance", {
        archive: baseline,
        archiveSha256: sha256(archive),
        install: "frozen isolated ignore-scripts",
        ...oldProvenance,
      });
      await discover(
        legacyCli,
        ["work", "create"],
        ["work", "show"],
        ["mail", "send"],
        ["mail", "read"],
        ["agent", "native"],
        ["agent", "activity", "list"],
      );
      const before = await seedSentinels(legacyCli, "before cutover");
      await proveSentinels(legacyCli, before);
      const session = {
        command: "native",
        provider: "pi",
        nativeSessionId: "restore-session",
        cwd: workspace,
        event: "metadata",
      };
      const { runId } = nativeReply.parse(
        await legacyCli(
          "--input",
          JSON.stringify({
            ...session,
            activity: [
              { kind: "tool-started", tool: "bash", callId: "old-call", summary: inputText },
              {
                kind: "tool-ended",
                tool: "bash",
                callId: "old-call",
                summary: inputText,
                outcome: "completed",
              },
              {
                kind: "tool-ended",
                tool: "bash",
                callId: "old-error",
                summary: errorText,
                outcome: "failed",
                truncated: true,
              },
            ],
          }),
          "agent",
        ),
      );
      const oldPage = z.object({ events: z.array(event) });
      const oldEvents = async () =>
        oldPage.parse(await legacyCli("agent", "activity", "list", runId)).events;
      const excerpts = await oldEvents();
      assert.deepEqual(
        excerpts.map((row) => [row.summary, row.outcome, row.truncated]),
        [
          [inputText, null, false],
          [inputText, "completed", false],
          [errorText, "failed", true],
        ],
      );
      report("legacy-verified", {
        ...before,
        runId,
        ids: excerpts.map(({ sequence }) => sequence),
      });
      const readyStatus = member
        .extend({ ready: z.literal(true), pid: z.int() })
        .parse(await legacyLake("status"));
      const readyInspect = inspect.parse(await admin(["inspect"]));
      assert.equal(readyInspect.memberCount, 1);
      assert.equal(readyInspect.members[0]?.path, workspace);
      const stopReply = member.parse(await legacyLake("stop"));
      assert.equal(stopReply.path, workspace);
      assert.deepEqual(z.array(member).parse(await admin(["lake", "list"])), []);
      const wal = `${database}-wal`;
      const receipt = join(root, "stopped.json");
      const backup = join(root, "legacy-before.db");
      writeFileSync(
        receipt,
        JSON.stringify({
          version: 1,
          fixture: "synthetic",
          home: legacyHome,
          tmp: legacyTmp,
          coreSource: realpathSync(join(legacyModules, "@botlake/core")),
          databaseSha256: sha256(database),
          databaseWalSha256: existsSync(wal) && statSync(wal).size > 0 ? sha256(wal) : null,
          hostStatus: ownHost,
          readyInspect,
          readyStatus,
          lakeInfo: oldInfo,
          stopReply,
        }),
        { mode: 0o600 },
      );
      const migrationArgs = [
        process.execPath,
        "--no-install",
        join(source, "scripts/activity-migrate.ts"),
        "--workspace",
        workspace,
        "--receipt",
        receipt,
        "--botlake",
        realpathSync(host.botlakeBin),
        "--backup",
        backup,
      ];
      const started = performance.now();
      const migration = Bun.spawnSync(migrationArgs, {
        cwd: root,
        env: legacyEnv,
        timeout: 30_000,
      });
      report("migration-command", {
        argv: migrationArgs,
        code: migration.exitCode,
        stdout: migration.stdout.toString(),
        stderr: migration.stderr.toString(),
        ms: performance.now() - started,
      });
      assert.equal(migration.exitCode, 0, "stopped Activity migration failed");
      const migrated = migrationReply.parse(JSON.parse(migration.stdout.toString())).data;
      copyFileSync(receipt, join(base, "legacy-stopped.json"));
      copyFileSync(backup, join(base, "legacy-before.db"));
      assert.equal(migrated.backup, backup);
      assert.equal(migrated.textDirectory, textDirectory);
      assert.equal(migrated.events, excerpts.length);
      assert.equal(migrated.gaps, 1);
      assert.equal(
        migrated.verifiedDays.reduce((sum, day) => sum + day.texts, 0),
        2,
      );
      assert.equal(
        migrated.verifiedDays.reduce((sum, day) => sum + day.capturedBytes, 0),
        Buffer.byteLength(inputText + errorText),
      );
      await legacy.assertTarget(await admin(["status"]));
      assert.deepEqual(z.array(member).parse(await admin(["lake", "list"])), []);
      const parkedModules = join(root, "legacy-modules");
      renameSync(legacyModules, parkedModules);
      writeFileSync(manifest, packedManifest);
      writeFileSync(lakeModule, packedConfig);
      await packedLake("start");
      assert.deepEqual(lakeInfo.parse(await packedLake("info")), packedProvenance.info);
      await proveSentinels(packedCli, before);
      const candidatePage = z.object({ events: z.array(candidateEvent) });
      const list = async () =>
        candidatePage.parse(await packedCli("agent", "activity", "list", runId)).events;
      const show = async (sequence: number) =>
        detail.parse(
          await packedCli("agent", "activity", "show", String(sequence), "--max-bytes", "4096"),
        );
      const totals = async () =>
        totalsReply.parse(await packedCli("agent", "activity", "totals", "--run", runId));
      const migratedEvents = await list();
      assert.deepEqual(
        migratedEvents.map((row) => [
          row.sequence,
          row.summary,
          row.outcome,
          row.truncated,
          row.text.state,
          row.text.reason,
          row.text.offeredBytes,
          row.text.capturedBytes,
        ]),
        excerpts.map((row) =>
          row.outcome === "completed"
            ? [row.sequence, "", "completed", false, "gap", "not-captured-before-cutover", null, 0]
            : [
                row.sequence,
                row.summary,
                row.outcome,
                row.truncated,
                "stored",
                null,
                null,
                Buffer.byteLength(row.summary),
              ],
        ),
      );
      const migratedTotals = await totals();
      assert.deepEqual(sumTotals(migratedTotals), {
        events: 3,
        capturedBytes: Buffer.byteLength(inputText + errorText),
        gaps: 1,
      });
      report("migration-verified", {
        ids: excerpts.map(({ sequence }) => sequence),
        totals: sumTotals(migratedTotals),
        backupBytes: statSync(backup).size,
      });

      const stopPacked = async () => {
        const status = inspect.parse(await host.botlake(["inspect"]));
        assert.equal(status.memberCount, 1);
        assert.equal(status.members[0]?.path, workspace);
        assert.equal(member.parse(await packedLake("stop")).path, workspace);
        assert.deepEqual(z.array(member).parse(await host.botlake(["lake", "list"])), []);
      };
      await stopPacked();
      assertNoLegacyTexts(database);
      const anchor = join(base, "candidate-anchor");
      snapshot(database, anchor);
      await packedLake("start");

      // Both branches use exactly the same lake, day and sequence, but different content.
      const [first] = excerpts;
      assert.ok(first !== undefined);
      const observedAt = first.at - 86_400_000;
      const addText = async (callId: string, value: string) => {
        const bytes = Buffer.byteLength(value);
        const observed = nativeReply.parse(
          await packedCli(
            "--input",
            JSON.stringify({
              ...session,
              capture: { version: 1, id: crypto.randomUUID(), observedAt },
              activity: [
                {
                  kind: "tool-started",
                  tool: "bash",
                  callId,
                  summary: "",
                  text: { kind: "whole", value, offeredBytes: bytes, capturedBytes: bytes },
                },
              ],
            }),
            "agent",
          ),
        );
        assert.equal(observed.runId, runId);
        const status = z.object({ queued: z.int().nonnegative() });
        const deadline = performance.now() + 5000;
        while (status.parse(await packedCli("agent", "activity", "status")).queued !== 0) {
          assert.ok(performance.now() < deadline, "Activity queue did not settle");
          await Bun.sleep(20);
        }
        const row = (await list()).find((item) => item.callId === callId);
        assert.ok(row !== undefined, "native Activity row absent after settling");
        assert.equal(row.at, observedAt);
        assert.equal(row.summary, value);
        assert.equal(row.text.state, "stored");
        const shown = await show(row.sequence);
        assert.equal(shown.body?.parts[0].text, value);
        return shown;
      };
      const after = await seedSentinels(packedCli, "after cutover");
      await proveSentinels(packedCli, after);
      const original = await addText("original-branch", "original branch α");
      const originalList = await list();
      const originalTotals = await totals();
      assert.deepEqual(sumTotals(originalTotals), {
        events: 4,
        capturedBytes: Buffer.byteLength(inputText + errorText + original.event.summary),
        gaps: 1,
      });
      await stopPacked();
      const matched = join(base, "candidate-matched");
      const footprint = snapshot(database, matched);
      assert.equal(
        footprint.image.filter(({ file }) => file.startsWith("world.db.text/")).length,
        2,
      );
      restore(database, anchor, base, true);
      await packedLake("start");
      const divergent = await addText("divergent-branch", "divergent branch β");
      assert.equal(divergent.event.sequence, original.event.sequence);
      assert.equal(divergent.event.at, original.event.at);
      assert.notEqual(divergent.event.summary, original.event.summary);
      const wrong = searchReply.parse(
        await packedCli("agent", "activity", "search", "divergent branch", "--target", runId),
      );
      assert.deepEqual(
        wrong.events.map(({ sequence }) => sequence),
        [divergent.event.sequence],
      );
      await stopPacked();
      const branch = join(base, "candidate-divergent");
      snapshot(database, branch);

      const sameStarted = performance.now();
      restore(database, matched, base, true);
      await packedLake("start");
      await proveSentinels(packedCli, before);
      await proveSentinels(packedCli, after);
      assert.deepEqual(await list(), originalList);
      assert.deepEqual(await show(original.event.sequence), original);
      assert.deepEqual(await totals(), originalTotals);
      report("same-generation-restored", {
        ms: performance.now() - sameStarted,
        footprint,
        ids: originalList.map(({ sequence }) => sequence),
        totals: sumTotals(originalTotals),
        sentinels: [before.work, before.mail, after.work, after.mail],
      });
      await stopPacked();

      // Restore the other branch's world and text first, then replace just its world.
      const mismatchStarted = performance.now();
      restore(database, branch, base, true);
      restore(database, matched, base, false);
      await packedLake("start");
      const refused = await show(original.event.sequence);
      assert.equal(refused.event.sequence, original.event.sequence);
      assert.equal(refused.event.callId, original.event.callId);
      assert.equal(refused.event.at, original.event.at);
      assert.equal(refused.event.text.state, "missing");
      assert.equal(refused.event.summary, "");
      assert.equal(refused.body, null);
      const mixed = await list();
      assert.deepEqual(
        mixed.filter(({ sequence }) => sequence !== original.event.sequence),
        migratedEvents,
      );
      assert.deepEqual(
        mixed.find(({ sequence }) => sequence === original.event.sequence),
        refused.event,
      );
      const search = searchReply.parse(
        await packedCli("agent", "activity", "search", "divergent branch", "--target", runId),
      );
      assert.deepEqual(search.events, []);
      assert.equal(search.complete, false);
      assert.ok(search.omissions.some(({ reason }) => reason === "missing"));
      assert.deepEqual(await totals(), originalTotals);
      await proveSentinels(packedCli, before);
      await proveSentinels(packedCli, after);
      report("mismatch-refused", {
        ms: performance.now() - mismatchStarted,
        reusedId: refused.event.sequence,
        reusedAt: refused.event.at,
        state: refused.event.text.state,
        searchOmissions: search.omissions,
        totalsUnchanged: true,
      });
      await stopPacked();

      const rollbackStarted = performance.now();
      const displaced = mkdtempSync(join(base, "rollback-displaced-"));
      displace(database, displaced, true);
      vacuum(backup, database);
      assert.equal(existsSync(textDirectory), false);
      renameSync(parkedModules, legacyModules);
      writeFileSync(manifest, legacyManifest);
      writeFileSync(lakeModule, legacyConfig);
      await legacyLake("start");
      assert.deepEqual(lakeInfo.parse(await legacyLake("info")), oldInfo);
      await proveSentinels(legacyCli, before);
      assert.deepEqual(await oldEvents(), excerpts);
      const fault = z.object({ code: z.literal("not-found"), message: z.string() });
      for (const [lostId, operation, sub] of [
        [after.work, "work", "show"],
        [after.mail, "mail", "read"],
      ] as const) {
        const missing = fault.parse(legacyBl(["--json", operation, sub, lostId], false));
        assert.ok(missing.message.includes(lostId));
      }
      report("legacy-rollback-verified", {
        ms: performance.now() - rollbackStarted,
        bytes: statSync(backup).size,
        restoredIds: excerpts.map(({ sequence }) => sequence),
        lost: { work: after.work, mail: after.mail, activity: [original.event.sequence] },
      });
      await legacy.assertTarget(await admin(["status"]));
      assert.equal(member.parse(await legacyLake("stop")).path, workspace);
      assert.deepEqual(z.array(member).parse(await admin(["lake", "list"])), []);
      report("passed", { trials: 1, evidence: base });
    } finally {
      await legacy.stop();
    }
  } finally {
    await host.close();
  }
}

type Cli = (...args: string[]) => Promise<unknown>;

async function discover(cli: Cli, ...paths: string[][]) {
  for (const path of paths) {
    const replies = await Promise.all([cli("help", ...path), cli("prime", ...path)]);
    for (const reply of replies) {
      const [op] = z
        .tuple([z.object({ name: z.string(), path: z.array(z.string()) })])
        .parse(reply);
      assert.deepEqual([op.name, ...op.path], path);
    }
  }
}

async function verifyPackages(
  info: z.infer<typeof lakeInfo>,
  workspace: string,
  locate: (name: string) => string,
) {
  const packageVersion = async (name: string) =>
    z
      .object({ name: z.literal(`@botlake/${name}`), version: z.string() })
      .parse(await Bun.file(join(locate(name), "package.json")).json()).version;
  assert.equal(info.path, workspace);
  assert.equal(info.configPath, join(workspace, ".botlake/lake.ts"));
  assert.equal(info.coreVersion, await packageVersion("core"));
  assert.deepEqual(info.extensions.map(({ name }) => name).toSorted(), [...extensions].toSorted());
  for (const ext of info.extensions) {
    const name = `extension-${ext.name}`;
    assert.equal(ext.version, await packageVersion(name));
    assert.ok(realpathSync(ext.source).startsWith(`${realpathSync(locate(name))}/`), ext.source);
  }
  return { info, coreRoot: realpathSync(locate("core")) };
}

async function seedSentinels(cli: Cli, title: string) {
  const work = created.parse(await cli("work", "create", title, "--purpose", "implementation")).id;
  const mail = created
    .extend({ status: z.literal("sent") })
    .parse(
      await cli("mail", "send", actor, title, "Synthetic restore sentinel", "--about", work),
    ).id;
  return { work, mail, title };
}

async function proveSentinels(cli: Cli, ref: Awaited<ReturnType<typeof seedSentinels>>) {
  assert.deepEqual(workReply.parse(await cli("work", "show", ref.work)).item, {
    id: ref.work,
    title: ref.title,
  });
  assert.deepEqual(mailReply.parse(await cli("mail", "read", ref.mail)), {
    id: ref.mail,
    subject: ref.title,
    body: "Synthetic restore sentinel",
    about: [ref.work],
    status: "sent",
  });
}

function sumTotals(totals: z.infer<typeof totalsReply>) {
  return totals.events.reduce(
    (sum, row) => ({
      events: sum.events + row.events,
      capturedBytes: sum.capturedBytes + row.capturedBytes,
      gaps: sum.gaps + row.gaps,
    }),
    { events: 0, capturedBytes: 0, gaps: 0 },
  );
}

function assertNoLegacyTexts(database: string) {
  using db = new Database(database, { readonly: true });
  assert.deepEqual(
    db
      .query(`
    SELECT name FROM pragma_table_info('run_activity_events') WHERE name = 'summary'
    UNION ALL
    SELECT name FROM sqlite_schema WHERE name GLOB 'run_activity_search*'
  `)
      .all(),
    [],
  );
}

function vacuum(from: string, to: string) {
  using db = new Database(from, { readonly: true });
  db.run("VACUUM INTO ?", [to]);
}

function dayFiles(textDirectory: string) {
  const files = readdirSync(textDirectory)
    .filter((name) => name.endsWith(".db"))
    .toSorted();
  for (const file of files) assert.match(file, /^\d{4}-\d{2}-\d{2}\.db$/u);
  return files;
}

function snapshot(database: string, destination: string) {
  const textDirectory = `${database}.text`;
  const names = ["world.db", ...dayFiles(textDirectory).map((name) => `world.db.text/${name}`)];
  const stopped = names.flatMap((file) =>
    ["", "-wal", "-shm", "-journal"].flatMap((suffix) => {
      const relative = file + suffix;
      const path = join(dirname(database), relative);
      return existsSync(path) ? [{ file: relative, bytes: statSync(path).size }] : [];
    }),
  );
  mkdirSync(destination, { mode: 0o700 });
  mkdirSync(join(destination, "world.db.text"), { mode: 0o700 });
  const image = names.map((file) => {
    const output = join(destination, file);
    vacuum(join(dirname(database), file), output);
    return { file, bytes: statSync(output).size };
  });
  return { stopped, image };
}

function restore(database: string, sourceSet: string, base: string, text: boolean) {
  displace(database, mkdtempSync(join(base, "displaced-")), text);
  vacuum(join(sourceSet, "world.db"), database);
  if (text) {
    const daySources = join(sourceSet, "world.db.text");
    const textDirectory = `${database}.text`;
    mkdirSync(textDirectory, { mode: 0o700 });
    for (const file of dayFiles(daySources))
      vacuum(join(daySources, file), join(textDirectory, file));
  }
}

function displace(database: string, destination: string, text: boolean) {
  for (const suffix of ["", "-wal", "-shm", "-journal", ...(text ? [".text"] : [])]) {
    const path = database + suffix;
    if (existsSync(path)) renameSync(path, join(destination, `world.db${suffix}`));
  }
}

function sha256(path: string) {
  return Bun.CryptoHasher.hash("sha256", readFileSync(path), "hex");
}

function report(stage: string, data: object) {
  console.log(JSON.stringify({ stage, ...data }));
}

await runTrial();

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { z } from "zod";

import { assertFixtureHome, fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { builtCli, executables } from "./fixtures/executables.ts";
import { source, startFixtureSupervisor } from "./fixtures/system.ts";

const fixtures = join(import.meta.dir, "fixtures/cutover");
const failure = "core-cutover: deliberately refused activation";
const saved = {
  botlake: {
    task: "101-sample-cabin",
    mail: "102-sample-cabin",
    name: "botlake",
    id: "00000000-0000-4000-8000-000000000100",
  },
  "linked-consumer": {
    task: "201-sample-cabin",
    mail: "202-sample-cabin",
    name: "linked consumer",
    id: "00000000-0000-4000-8000-000000000200",
  },
};
const id = z.object({ id: z.string() });
const missingCore = /ENOENT:.*(?:no such file or directory).*node_modules\/@botlake\/core/u;
const leaseClaim = z.object({ slot: z.number().int(), token: z.uuid(), holder: z.string() });
const memberInfo = z.object({
  path: z.string(),
  state: z.literal("ready"),
  generation: z.string(),
});
const inspect = z.object({
  members: z.array(z.object({ path: z.string() }).loose()),
  custody: z.object({ activeProcesses: z.number().int() }),
});
const info = z.object({
  configPath: z.string(),
  extensions: z.array(
    z.object({
      name: z.string(),
      source: z.string().nullable(),
      packageJson: z.string().nullable(),
    }),
  ),
});

test("real lake copies survive a refused source replacement and offline target-only recovery", async () => {
  const { botlake, bl } = executables(await builtCli());
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bl-cutover-")));
  const home = join(dir, "home");
  const repo = join(dir, "botlake");
  const consumer = join(dir, "linked-consumer");
  const bin = join(dir, "bin");
  const env = fixtureEnv(home, {
    HOME: home,
    BL_ACTOR: "fixture",
    TMPDIR: dir,
    PATH: `${bin}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const git = (cwd: string, ...args: string[]) => command(["git", ...args], cwd, env);
  const install = (cwd: string, ...args: string[]) =>
    command(["bun", "install", "--offline", "--ignore-scripts", ...args], cwd, env);
  const admin = async (...args: string[]): Promise<unknown> =>
    JSON.parse(await command([botlake, ...args], dir, env));
  const call = async (
    path: string,
    op: string,
    input: object,
    identity = "fixture",
  ): Promise<unknown> =>
    JSON.parse(
      await command(
        [bl, "--workspace", path, "--identity", identity, "--input", JSON.stringify(input), op],
        dir,
        env,
      ),
    );
  const start = async (workspace: string) => admin("lake", "start", "--workspace", workspace);
  const member = async (path: string) =>
    memberInfo.parse(
      inspect.parse(await admin("inspect")).members.find((entry) => entry.path === path),
    );
  const preflight = (workspace: string) =>
    command(
      ["bun", "--no-install", join(repo, "scripts/core-cutover-preflight.ts"), workspace],
      dir,
      env,
    );

  try {
    await mkdir(home);
    await mkdir(bin);
    await symlink(process.execPath, join(bin, "bun"));
    if ((await git(source, "status", "--porcelain", "--untracked-files=no")).length > 0)
      throw new Error(
        "The cutover rehearsal tests committed source. Commit tracked changes before running it.",
      );
    await git(dir, "clone", "--quiet", "--no-hardlinks", source, repo);
    await git(repo, "config", "user.name", "Cutover Rehearsal");
    await git(repo, "config", "user.email", "cutover@example.invalid");

    await assert.rejects(preflight(repo), missingCore);
    await copyInstallation(repo);
    await addSourceNeighbor(repo);
    await install(repo);
    await git(repo, "add", "package.json", ".botlake", "bun.lock");
    await git(repo, "commit", "-m", "test-only source neighbor workspace");
    const good = await git(repo, "rev-parse", "HEAD");
    await install(repo, "--frozen-lockfile");
    const goodRunner = await preflight(repo);

    await cp(join(fixtures, "linked-consumer"), join(consumer, ".botlake"), { recursive: true });
    await Bun.write(
      join(consumer, ".botlake/package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: {
          "@botlake/core": "link:../../botlake/packages/core",
          "@botlake/extension-batteries": "link:../../botlake/extensions/batteries",
          "@botlake/extension-ct-config": "link:../../botlake/extensions/ct-config",
          "@botlake/extension-identity": "link:../../botlake/extensions/identity",
          zod: "link:../../botlake/node_modules/zod",
        },
      }),
    );
    await install(join(consumer, ".botlake"));
    expect(await preflight(consumer)).toBe(goodRunner);
    await restoreDatabase(repo, "botlake");
    await restoreDatabase(consumer, "linked-consumer");
    expect(databaseId(repo)).toEqual({ lake_id: saved.botlake.id });
    expect(databaseId(consumer)).toEqual({ lake_id: saved["linked-consumer"].id });

    const logPath = join(dir, "supervisor.stderr");
    const supervisor = await startFixtureSupervisor(
      botlake,
      env,
      logPath,
      async (args, signal): Promise<unknown> =>
        JSON.parse(await command([botlake, ...args], dir, env, signal)),
    );
    let failed: { cause: unknown } | undefined;
    try {
      await start(repo);
      await start(consumer);
      const neighbour = await member(repo);
      const original = await member(consumer);

      for (const workspace of [repo, consumer]) {
        const loaded = info.parse(await admin("lake", "info", "--workspace", workspace));
        expect(loaded.configPath).toBe(join(workspace, ".botlake/lake.ts"));
        const ui = loaded.extensions.find((ext) => ext.name === "ui");
        const uiPackage = z.string().parse(ui?.packageJson);
        expect(uiPackage).toStartWith(join(repo, "node_modules/.bun/"));
        expect(await Bun.file(uiPackage).json()).toMatchObject({ name: "@botlake/extension-ui" });
        expect(await call(workspace, "bins", { command: "plan", name: "ui" })).toMatchObject({
          bin: "ui",
        });
        expect(loaded.extensions.find((ext) => ext.name === "work")?.source).toStartWith(
          join(repo, "extensions/work/"),
        );
        if (workspace === consumer)
          expect(loaded.extensions.find((ext) => ext.name === "lease")?.source).toBe(
            join(consumer, ".botlake/lease.ts"),
          );
      }
      await proveSentinels(repo, "botlake");
      await proveSentinels(consumer, "linked-consumer");
      expect(await call(consumer, "lease", { command: "list" })).toEqual({ holders: [], free: 2 });
      const session = {
        command: "native",
        provider: "pi",
        cwd: consumer,
        nativeSessionId: "lease-rehearsal",
      };
      const { identity } = z
        .object({ identity: z.string() })
        .parse(await call(consumer, "agent", session));
      const claim = leaseClaim.parse(
        await call(consumer, "lease", { command: "claim", reason: "Cutover rehearsal" }, identity),
      );
      expect(claim).toMatchObject({ holder: identity, slot: 0 });

      const backupPath = join(dir, "before.db");
      backupDatabase(consumer, backupPath);
      const later = id.parse(
        await call(consumer, "work", {
          command: "create",
          purpose: "implementation",
          title: "Committed after backup",
          audience: "HITL",
        }),
      ).id;
      {
        using backup = new Database(backupPath, { readonly: true });
        expect(backup.query("SELECT id FROM nodes WHERE id = ?").get(later)).toBeNull();
      }
      const gate = id.parse(
        await call(consumer, "gate", {
          command: "create",
          title: "Harmless cutover wake",
          probe: "delay",
          param: ["duration=5m"],
        }),
      ).id;
      const wake = gateWake(consumer, gate);

      await breakActivation(repo);
      // The bad lock no longer owns this direct workspace link.
      await rm(join(repo, ".botlake/node_modules/@botlake/core"));
      await install(repo, "--frozen-lockfile");
      await git(repo, "add", "packages/core", ".botlake/package.json", "bun.lock");
      await git(repo, "commit", "-m", "test-only source revision refuses activation");
      const bad = await git(repo, "rev-parse", "HEAD");
      expect(await git(repo, "diff", "--name-only", good, bad, "--", "bun.lock")).toBe("bun.lock");
      await preflight(consumer);
      assertFixtureHome(await admin("status"), home, supervisor.pid);
      await assert.rejects(
        command([botlake, "lake", "restart", "--workspace", consumer], dir, env),
        {
          message: new RegExp(failure, "u"),
        },
      );
      expect(await admin("lake", "list")).toMatchObject([{ name: "botlake", path: repo }]);
      expect(await member(repo)).toEqual(neighbour);
      expect(await call(repo, "bins", { command: "plan", name: "ui" })).toMatchObject({
        bin: "ui",
      });

      // Forward revert on the source checkout, while the target is down. No operation calls to
      // the linked consumer until it is ready again, and no writes to either the backup or current DB.
      await git(repo, "revert", "--no-edit", bad);
      expect(await git(repo, "diff", "--name-only", good)).toBe("");
      // The installed tree is still from the bad lock. The good source requires the direct link.
      await assert.rejects(preflight(repo), missingCore);
      expect(databaseId(consumer)).toEqual({ lake_id: saved["linked-consumer"].id });
      const pending = gateWake(consumer, gate);
      expect(wasRecorded(consumer, wake)).toBe(true);

      await install(repo, "--frozen-lockfile");
      expect(await preflight(repo)).toBe(goodRunner);
      expect(await preflight(consumer)).toBe(goodRunner);
      await start(consumer);
      const replacement = await member(consumer);
      expect(replacement.generation).not.toBe(original.generation);
      expect(await member(repo)).toEqual(neighbour);
      expect(databaseId(repo)).toEqual({ lake_id: saved.botlake.id });
      expect(databaseId(consumer)).toEqual({ lake_id: saved["linked-consumer"].id });
      expect(wasRecorded(consumer, pending)).toBe(true);
      await proveSentinels(repo, "botlake");
      await proveSentinels(consumer, "linked-consumer");
      expect(await call(consumer, "work", { command: "show", id: later })).toMatchObject({
        item: {
          id: later,
          title: "Committed after backup",
          purpose: "implementation",
          created: { status: "recorded", by: "fixture" },
        },
      });
      expect(await call(consumer, "lease", { command: "list" })).toEqual({
        holders: [claim],
        free: 1,
      });
      await call(consumer, "agent", { ...session, event: "session-end" });
      expect(await call(consumer, "lease", { command: "list" })).toEqual({ holders: [], free: 2 });
      expect(inspect.parse(await admin("inspect")).custody.activeProcesses).toBe(0);
    } catch (cause) {
      failed = { cause };
    } finally {
      try {
        await supervisor.stop();
      } catch (cleanup) {
        failed = {
          cause:
            failed === undefined
              ? cleanup
              : new AggregateError([failed.cause, cleanup], "Rehearsal and shutdown failed", {
                  cause: failed.cause,
                }),
        };
      }
    }
    if (failed !== undefined) {
      const log = await Bun.file(logPath)
        .text()
        .catch((error: unknown) => `Log unavailable: ${String(error)}`);
      throw new Error(`Cutover supervisor log:\n${log}`, failed);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  async function proveSentinels(workspace: string, name: keyof typeof saved) {
    const { task, mail, name: label } = saved[name];
    expect(await call(workspace, "work", { command: "show", id: task })).toMatchObject({
      item: { id: task, title: `${label} copied task`, state: "closed" },
    });
    expect(await call(workspace, "mail", { command: "read", id: mail })).toMatchObject({
      id: mail,
      subject: `${label} copied mail`,
      body: "Redacted fixture",
      about: [task],
      status: "acknowledged",
    });
  }
}, 120_000);

async function command(
  argv: [string, ...string[]],
  cwd: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string> {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    ...(signal === undefined ? {} : { signal }),
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  if (code !== 0) throw new Error(`${basename(argv[0])} exited ${code}:\n${output}${error}`);
  return output.trim();
}

function dbPath(workspace: string): string {
  return join(workspace, ".botlake/world.db");
}

async function restoreDatabase(workspace: string, name: keyof typeof saved): Promise<void> {
  const schema = await Bun.file(join(fixtures, "schema.sql")).text();
  const rows = await Bun.file(join(fixtures, `${name}.sql`)).text();
  using db = new Database(dbPath(workspace));
  db.run(schema);
  db.run(rows);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}

function backupDatabase(workspace: string, path: string): void {
  using db = new Database(dbPath(workspace), { readonly: true });
  db.run("VACUUM INTO ?", [path]);
}

function databaseId(workspace: string): unknown {
  using db = new Database(dbPath(workspace), { readonly: true });
  return db.query("SELECT lake_id FROM lake_metadata WHERE singleton = 1").get();
}

const wakeToken = z.object({ key: z.string(), generation: z.string() });

function gateWake(workspace: string, gate: string) {
  using db = new Database(dbPath(workspace), { readonly: true });
  return wakeToken.parse(
    db
      .query("SELECT key, generation FROM wakes WHERE key GLOB ? ORDER BY at DESC LIMIT 1")
      .get(`gate/${gate}/*`),
  );
}

function wasRecorded(workspace: string, wake: z.infer<typeof wakeToken>): boolean {
  using db = new Database(dbPath(workspace), { readonly: true });
  return (
    db
      .query(`
    SELECT 1 FROM wakes WHERE key = ?1 AND generation = ?2
    UNION ALL
    SELECT 1 FROM wake_history WHERE key = ?1 AND generation = ?2 AND status = 'completed'
  `)
      .get(wake.key, wake.generation) !== null
  );
}

async function copyInstallation(repo: string): Promise<void> {
  const lock = z
    .object({ workspaces: z.record(z.string(), z.unknown()) })
    .parse(Bun.JSONC.parse(await Bun.file(join(repo, "bun.lock")).text()));
  for (const workspace of Object.keys(lock.workspaces)) {
    const dir = join(workspace, "node_modules");
    // A workspace with no dependencies has no node_modules. The root store itself is required.
    if (workspace !== "" && !(await readdir(join(source, workspace))).includes("node_modules"))
      continue;
    await cp(join(source, dir), join(repo, dir), {
      mode: constants.COPYFILE_FICLONE,
      recursive: true,
      verbatimSymlinks: true,
    });
  }
}

async function addSourceNeighbor(repo: string): Promise<void> {
  await cp(join(fixtures, "source-neighbor"), join(repo, ".botlake"), { recursive: true });
  const manifest = join(repo, "package.json");
  const pkg = z
    .object({ workspaces: z.array(z.string()) })
    .loose()
    .parse(await Bun.file(manifest).json());
  pkg.workspaces.push(".botlake");
  await Bun.write(manifest, JSON.stringify(pkg, null, 2) + "\n");
}

async function breakActivation(repo: string): Promise<void> {
  const core = join(repo, "packages/core");
  const entry = join(core, "package.json");
  const pkg = z
    .object({ exports: z.object({ ".": z.string() }).loose() })
    .loose()
    .parse(await Bun.file(entry).json());
  const original = JSON.stringify(pkg.exports["."]);
  const shim = "cutover-refusal.ts";
  pkg.exports["."] = `./${shim}`;
  await Bun.write(entry, JSON.stringify(pkg, null, 2) + "\n");
  await Bun.write(
    join(core, shim),
    `
import { createLake as healthyLake, type LakeDefinition } from ${original};
export * from ${original};
export function createLake(definition: LakeDefinition): LakeDefinition {
  return healthyLake({ ...definition, extensions: [...definition.extensions, {
    name: "cutover-activation-failure",
    activate() { throw new Error(${JSON.stringify(failure)}); },
  }] });
}
`,
  );
  // Change only a workspace edge in the lock: no new registry inputs for the deliberately bad revision.
  const manifest = join(repo, ".botlake/package.json");
  const lock = join(repo, "bun.lock");
  const dependencyManifest = z.object({ dependencies: z.record(z.string(), z.string()) }).loose();
  const neighbor = dependencyManifest.parse(await Bun.file(manifest).json());
  const locked = z
    .object({ workspaces: z.object({ ".botlake": dependencyManifest }).loose() })
    .loose()
    .parse(Bun.JSONC.parse(await Bun.file(lock).text()));
  delete neighbor.dependencies["@botlake/core"];
  delete locked.workspaces[".botlake"].dependencies["@botlake/core"];
  await Bun.write(manifest, JSON.stringify(neighbor, null, 2) + "\n");
  await Bun.write(lock, JSON.stringify(locked, null, 2) + "\n");
}

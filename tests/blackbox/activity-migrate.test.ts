import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ActivityMigrationCheck } from "@botlake/extension-agents/activity-migration";
import { z } from "zod";

import { runStoppedActivityTrial } from "../../scripts/activity-migrate.ts";
import { builtCli, executables } from "./fixtures/executables.ts";
import { startFixtureSupervisor } from "./fixtures/system.ts";

const source = realpathSync(join(import.meta.dir, "../.."));
const script = join(source, "scripts/activity-migrate.ts");
const id = z.object({ id: z.string() });
const day = "2026-12-16";
const nextDay = "2026-12-17";
const text = "original ☃ input";
const error = "error: ".padEnd(1998, "x") + "🧪";

// The legacy Activity tables only. Core, Work and Mail are bootstrapped by the real linked lake.
const legacySchema = `
  CREATE TABLE run_activity (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, invocation TEXT, identity TEXT,
    provider TEXT NOT NULL, session_id TEXT, session_path TEXT,
    capabilities TEXT NOT NULL DEFAULT '[]', started_at INTEGER NOT NULL,
    last_observed_at INTEGER, ended_at INTEGER, expires_at INTEGER,
    expired_at INTEGER, event_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE run_activity_totals (
    activity_id TEXT PRIMARY KEY REFERENCES run_activity(id), usage TEXT NOT NULL
  );
  CREATE TABLE run_activity_estimates (
    activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
    turn_id TEXT, model TEXT, input_tokens INTEGER, cache_read_tokens INTEGER,
    cache_write_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
    usd REAL, rate_date TEXT NOT NULL
  );
  CREATE TABLE run_activity_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
    kind TEXT NOT NULL, turn_id TEXT, call_id TEXT, tool TEXT, role TEXT,
    summary TEXT NOT NULL, outcome TEXT, truncated INTEGER NOT NULL, usage TEXT
  );
  CREATE VIRTUAL TABLE run_activity_search USING fts5(
    summary, content='run_activity_events', content_rowid='sequence'
  );
  CREATE TRIGGER run_activity_search_insert AFTER INSERT ON run_activity_events BEGIN
    INSERT INTO run_activity_search(rowid, summary) VALUES (new.sequence, new.summary);
  END;
  CREATE TRIGGER run_activity_search_delete AFTER DELETE ON run_activity_events BEGIN
    INSERT INTO run_activity_search(run_activity_search, rowid, summary)
      VALUES ('delete', old.sequence, old.summary);
  END;
`;

test("source-linked stopped fixture verifies Activity text, refuses unsafe targets and restores Node/Mail as a pair", async () => {
  const binaries = executables(await builtCli());
  const botlake = realpathSync(binaries.botlake);
  const bl = realpathSync(binaries.bl);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bl-activity-migrate-")));
  const workspace = join(root, "ws");
  const config = join(workspace, ".botlake");
  const home = join(root, "home");
  const host = join(root, "host");
  const tmp = join(root, "tmp");
  const database = join(config, "world.db");
  const textDirectory = `${database}.text`;
  const backup = join(root, "before.db");
  const receipt = join(root, "stopped.json");
  const env = {
    HOME: home,
    BL_HOME: host,
    TMPDIR: tmp,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const paths = { workspace, botlake, receipt, backup };
  const flags = Object.entries(paths).flatMap(([key, value]) => [`--${key}`, value]);
  const admin = (...args: string[]) => cli([botlake, ...args]);
  const lake = (operation: string) => admin("lake", operation, "--workspace", workspace);
  const call = (op: string, input: object) =>
    cli([
      bl,
      "--workspace",
      workspace,
      "--identity",
      "fixture",
      "--input",
      JSON.stringify(input),
      op,
    ]);
  const migrate = () =>
    Bun.spawnSync([process.execPath, "--no-install", script, ...flags], {
      cwd: root,
      env,
      timeout: 20_000,
    });

  for (const dir of [workspace, config, home, host, tmp]) mkdirSync(dir, { mode: 0o700 });
  try {
    const modules = join(config, "node_modules/@botlake");
    mkdirSync(modules, { recursive: true });
    const packages = {
      core: "packages/core",
      "extension-identity": "extensions/identity",
      "extension-batteries": "extensions/batteries",
      "extension-mail": "extensions/mail",
    };
    for (const [name, path] of Object.entries(packages))
      symlinkSync(join(source, path), join(modules, name));
    writeFileSync(
      join(config, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: Object.fromEntries(
          Object.entries(packages).map(([name, path]) => [
            `@botlake/${name}`,
            `link:${join(source, path)}`,
          ]),
        ),
      }),
    );
    const configure = (legacy: boolean) => {
      writeFileSync(
        join(config, "lake.ts"),
        `
      import { createLake } from "@botlake/core";
      import identity from "@botlake/extension-identity";
      import batteries from "@botlake/extension-batteries";
      import mail from "@botlake/extension-mail";
      const expiry = { name: "legacy-expiry", activate(ctx) {
        ctx.scheduler.register("agents/activity-expire", () => {});
      }};
      export const lake = createLake({ extensions: [identity, batteries, mail, ...(${legacy} ? [expiry] : [])] });
    `,
      );
    };

    configure(false);
    const supervisor = await startFixtureSupervisor(
      botlake,
      env,
      join(root, "supervisor.stderr"),
      (args, signal) => cli([botlake, ...args], signal),
    );
    try {
      const hostStatus = await admin("status");
      await supervisor.assertTarget(hostStatus);
      await lake("start");
      const task = id.parse(
        await call("node", {
          command: "add",
          title: "Before Activity migration",
        }),
      ).id;
      const mail = id.parse(
        await call("mail", {
          command: "send",
          to: "fixture",
          subject: "Before Activity migration",
          body: "Original Mail sentinel",
          about: task,
        }),
      ).id;
      const proveSentinels = async () => {
        expect(await call("node", { command: "show", id: task })).toMatchObject({
          id: task,
          title: "Before Activity migration",
        });
        expect(await call("mail", { command: "read", id: mail })).toMatchObject({
          id: mail,
          body: "Original Mail sentinel",
          about: [task],
        });
      };
      await proveSentinels();
      const readyStatus = await lake("status");
      const readyInspect = await admin("inspect");
      const lakeInfo = await lake("info");
      expect(lakeInfo).toMatchObject({
        extensions: [
          { name: "identity", source: join(source, "extensions/identity/src/index.ts") },
          { name: "batteries", source: join(source, "extensions/batteries/src/index.ts") },
          { name: "mail", source: join(source, "extensions/mail/src/index.ts") },
        ],
      });
      const run = id.parse(
        await call("node", {
          command: "add",
          title: "Historical run fixture",
        }),
      ).id;
      const stopReply = await lake("stop");
      seedLegacy(database, run, task);
      expect(await admin("lake", "list")).toEqual([]);
      const claim = {
        version: 1,
        fixture: "synthetic",
        home,
        tmp,
        coreSource: join(source, "packages/core"),
        databaseSha256: sha256(database),
        databaseWalSha256: null,
        hostStatus,
        readyStatus,
        readyInspect,
        lakeInfo,
        stopReply,
      };
      writeFileSync(receipt, JSON.stringify({ ...claim, databaseSha256: "0".repeat(64) }), {
        mode: 0o600,
      });
      const refused = migrate();
      expect(refused.exitCode).toBe(1);
      expect(refusal(refused.stdout).error.code).toBe("preflight");
      expect(refusal(refused.stdout).error.message).toContain("stopped snapshot");
      expect(existsSync(backup)).toBe(false);
      writeFileSync(receipt, JSON.stringify(claim));

      const old = legacyEvents(database);
      const lakeId = withReadonly(database, (db) =>
        db.query("SELECT lake_id FROM lake_metadata").get(),
      );
      mkdirSync(textDirectory, { mode: 0o700 });
      const foreign = join(textDirectory, "not-owned");
      writeFileSync(foreign, "leave intact");
      const existing = migrate();
      expect(existing.exitCode).toBe(1);
      expect(refusal(existing.stdout).error.code).toBe("snapshot");
      expect(refusal(existing.stdout).error.message).toContain("text directory already exists");
      expect(readFileSync(foreign, "utf8")).toBe("leave intact");
      expect(existsSync(backup)).toBe(false);
      renameSync(textDirectory, join(root, "foreign-text"));

      const injected: ActivityMigrationCheck = {
        beforeCommit() {
          throw new Error("injected before commit");
        },
      };
      const failedBackup = join(root, "failed-attempt.db");
      await rejects(
        runStoppedActivityTrial({ ...paths, backup: failedBackup }, injected),
        /injected before commit/u,
      );
      expect(existsSync(textDirectory)).toBe(false);
      expect(legacyEvents(database)).toEqual(old);
      expect(legacyEvents(failedBackup)).toEqual(old);
      expect(sha256(database)).toBe(claim.databaseSha256);

      const success = migrate();
      expect({
        code: success.exitCode,
        output: success.stdout.toString(),
        error: success.stderr.toString(),
      }).toMatchObject({ code: 0, error: "" });
      const bytes = Buffer.byteLength(text);
      const errorBytes = Buffer.byteLength(error);
      expect(JSON.parse(success.stdout.toString())).toMatchObject({
        ok: true,
        data: {
          database,
          backup,
          textDirectory,
          events: 7,
          gaps: 3,
          rollbackLosesPostSwitchWrites: true,
          verifiedDays: [
            { day, texts: 1, capturedBytes: bytes, storedBytes: bytes },
            { day: nextDay, texts: 1, capturedBytes: errorBytes },
          ],
        },
      });
      expect(legacyEvents(backup)).toEqual(old);
      const bindings = withReadonly(database, (db) => {
        expect(
          db.query("SELECT tasks, repo, expires_at FROM run_activity WHERE id = 'stream'").get(),
        ).toEqual({ tasks: JSON.stringify([task]), repo: "fixture-repo", expires_at: null });
        expect(
          db.query("SELECT key FROM wakes WHERE handler = 'agents/activity-expire'").all(),
        ).toEqual([]);
        expect(
          db.query("SELECT status FROM wake_history WHERE generation = 'old-timer'").all(),
        ).toEqual([{ status: "cancelled" }]);
        expect(
          db.query("SELECT name FROM sqlite_schema WHERE name GLOB 'run_activity_search*'").all(),
        ).toEqual([]);
        expect(
          db
            .query(
              "SELECT name FROM pragma_table_info('run_activity_events') WHERE name = 'summary'",
            )
            .all(),
        ).toEqual([]);
        expect(
          db
            .query(
              "SELECT sequence, text_reason, outcome, offered_bytes, captured_bytes FROM run_activity_events WHERE text_state = 'gap' ORDER BY sequence",
            )
            .all(),
        ).toEqual([
          {
            sequence: 2,
            text_reason: "not-captured-before-cutover",
            outcome: "completed",
            offered_bytes: null,
            captured_bytes: 0,
          },
          {
            sequence: 3,
            text_reason: "not-captured-before-cutover",
            outcome: "completed",
            offered_bytes: null,
            captured_bytes: 0,
          },
          {
            sequence: 7,
            text_reason: "not-captured-before-cutover",
            outcome: "completed",
            offered_bytes: null,
            captured_bytes: 0,
          },
        ]);
        expect(
          db
            .query(
              "SELECT SUM(events) AS events, SUM(offered_known) AS known, SUM(captured_bytes) AS captured, SUM(gaps) AS gaps, SUM(clipped) AS clipped FROM run_activity_event_daily",
            )
            .get(),
        ).toEqual({ events: 7, known: 0, captured: bytes + errorBytes, gaps: 3, clipped: 1 });
        return db
          .query(
            "SELECT sequence, text_binding, captured_bytes, excerpt_tokens, truncated FROM run_activity_events WHERE text_state = 'stored' ORDER BY sequence",
          )
          .all();
      });
      const verifyDiskEntry = (entryDay: string, body: string) =>
        withReadonly(join(textDirectory, `${entryDay}.db`), (db) => {
          const row = z
            .object({
              sequence: z.number(),
              binding: z.uuid(),
              raw_bytes: z.number(),
              data: z.instanceof(Uint8Array),
              codec: z.enum(["zstd", "raw"]),
              excerpt_tokens: z.number(),
            })
            .parse(
              db
                .query(
                  "SELECT sequence, binding, raw_bytes, data, codec, excerpt_tokens FROM activity_text",
                )
                .get(),
            );
          expect(
            Buffer.from(
              row.codec === "raw" ? row.data : Bun.zstdDecompressSync(row.data),
            ).toString(),
          ).toBe(body);
          expect(db.query("SELECT COUNT(*) AS count FROM activity_text").get()).toEqual({
            count: 1,
          });
          return {
            sequence: row.sequence,
            text_binding: row.binding,
            captured_bytes: row.raw_bytes,
            excerpt_tokens: row.excerpt_tokens,
            truncated: Number(entryDay === nextDay),
          };
        });
      expect(bindings).toEqual([verifyDiskEntry(day, text), verifyDiskEntry(nextDay, error)]);
      expect(await admin("lake", "list")).toEqual([]);

      await lake("start");
      await proveSentinels();
      const after = id.parse(
        await call("node", {
          command: "add",
          title: "Explicitly lost on rollback",
        }),
      ).id;
      expect(await call("node", { command: "show", id: after })).toMatchObject({
        id: after,
      });
      await lake("stop");
      expect(await admin("lake", "list")).toEqual([]);
      // Keep the candidate DB and any sidecars with the candidate text outside the workspace.
      const displaced = join(root, "candidate-pair");
      mkdirSync(displaced, { mode: 0o700 });
      for (const suffix of ["", "-wal", "-shm", ".text"]) {
        if (existsSync(database + suffix))
          renameSync(database + suffix, join(displaced, `world.db${suffix}`));
      }
      withReadonly(backup, (db) => db.run("VACUUM INTO ?", [database]));
      expect(existsSync(textDirectory)).toBe(false);
      expect(legacyEvents(database)).toEqual(old);
      expect(
        withReadonly(database, (db) => db.query("SELECT lake_id FROM lake_metadata").get()),
      ).toEqual(lakeId);
      expect(
        withReadonly(database, (db) => db.query("SELECT id FROM nodes WHERE id = ?").get(after)),
      ).toBeNull();
      expect(
        withReadonly(database, (db) =>
          db.query("SELECT generation FROM wakes WHERE handler = 'agents/activity-expire'").get(),
        ),
      ).toEqual({ generation: "old-timer" });
      // The restored database needs its original handler. The candidate above starts without it.
      configure(true);
      await lake("start");
      await proveSentinels();
      await lake("stop");
      expect(await admin("lake", "list")).toEqual([]);
    } finally {
      await supervisor.stop();
    }
  } finally {
    rmSync(root, { recursive: true });
  }

  async function cli(argv: [string, ...string[]], signal?: AbortSignal): Promise<unknown> {
    const child = Bun.spawn(argv, {
      cwd: root,
      env,
      ...(signal === undefined ? {} : { signal }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    if (code !== 0) throw new Error(`${argv.join(" ")}: ${stderr}${stdout}`);
    return JSON.parse(stdout);
  }
}, 60_000);

function refusal(output: Uint8Array) {
  return z
    .object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) })
    .parse(JSON.parse(Buffer.from(output).toString()));
}

function seedLegacy(path: string, run: string, task: string) {
  using db = new Database(path);
  db.run(legacySchema);
  const at = Date.parse(`${day}T20:00:00Z`);
  db.run(
    "INSERT INTO run_activity(id, run_id, provider, started_at, event_count, expires_at) VALUES ('stream', ?, 'pi', ?, 7, ?)",
    [run, at, at + 1000],
  );
  db.run("INSERT INTO attributes (node_id, key, value) VALUES (?, 'agent/context', ?)", [
    run,
    JSON.stringify({ repo: "fixture-repo" }),
  ]);
  db.run("INSERT INTO edges VALUES (?, ?, 'serves', '{}')", [run, task]);
  db.run(
    `INSERT INTO wakes(key, at, handler, payload, generation)
          VALUES ('agents/activity/stream', ?, 'agents/activity-expire', '{"id":"stream"}', 'old-timer')`,
    [at + 1000],
  );
  const insert = db.query(`
    INSERT INTO run_activity_events(activity_id, at, kind, turn_id, call_id, tool, summary, outcome, truncated)
    VALUES ('stream', ?, ?, 'turn', ?, ?, ?, ?, ?)
  `);
  insert.run(at, "tool-started", "a", "bash", text, null, 0);
  insert.run(at + 50, "tool-ended", "a", "bash", text, "completed", 0);
  insert.run(at + 60, "tool-ended", "b", "bash", "", "completed", 0);
  insert.run(at + 70, "message", null, null, "", null, 0);
  insert.run(at + 80, "turn-ended", null, null, "", null, 0);
  insert.run(Date.parse(`${nextDay}T01:20:00Z`), "tool-ended", "c", "bash", error, "failed", 1);
  insert.run(Date.parse(`${nextDay}T01:21:00Z`), "tool-ended", "a", "bash", text, "completed", 0);
}

function legacyEvents(path: string) {
  return withReadonly(path, (db) => ({
    events: db.query("SELECT * FROM run_activity_events ORDER BY sequence").all(),
    matches: db
      .query(
        "SELECT rowid FROM run_activity_search WHERE run_activity_search MATCH 'original' ORDER BY rowid",
      )
      .all(),
  }));
}

function withReadonly<A>(path: string, read: (db: Database) => A): A {
  using db = new Database(path, { readonly: true });
  return read(db);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

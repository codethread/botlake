import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { rebuildActivityTotals, upgradeActivitySchema } from "./activity-ledger.ts";
import { openActivityTextStore, type TextRef } from "./activity-text/index.ts";

const legacyRow = Schema.Struct({
  sequence: Schema.Int,
  activity_id: Schema.String,
  at: Schema.Int,
  kind: Schema.Literals([
    "session-started",
    "session-ended",
    "turn-started",
    "turn-ended",
    "tool-started",
    "tool-ended",
    "message",
    "usage",
  ]),
  call_id: Schema.NullOr(Schema.String),
  summary: Schema.String,
  truncated: Schema.Literals([0, 1]),
});
const decodeRows = Schema.decodeUnknownSync(Schema.Array(legacyRow));

type LegacyRow = typeof legacyRow.Type;
type TextPlan =
  | { state: "stored"; ref: TextRef; value: string; capturedBytes: number }
  | { state: "gap" | "empty" | "none" };
interface EventPlan {
  row: LegacyRow;
  text: TextPlan;
  durationMs: number | null;
}
interface DayCheck {
  day: string;
  texts: number;
  capturedBytes: number;
  storedBytes: number;
}

/** Provenance and custody are established by the tool; it retains ownership through this call. */
export interface StoppedActivityMigration {
  database: string;
  backup: string;
  /** Synchronously reject if stopped custody or the authorized database snapshot changed. */
  revalidate: () => void;
}

/** Test seam inside the write transaction, after all writes and before SQLite commits. */
export interface ActivityMigrationCheck {
  beforeCommit: () => void;
}

export interface ActivityMigrationResult {
  lakeId: string;
  database: string;
  backup: string;
  textDirectory: string;
  events: number;
  gaps: number;
  verifiedDays: readonly DayCheck[];
  rollbackLosesPostSwitchWrites: true;
}

type Stage = "snapshot" | "backup" | "text" | "commit";

export class ActivityMigrationError extends Error {
  constructor(
    readonly stage: Stage,
    cause: unknown,
  ) {
    super(`${stage}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** Standalone tooling only. Importing it neither activates Agents nor opens a store. */
export const migrateStoppedActivity = Effect.fnUntraced(function* (
  fixture: StoppedActivityMigration,
  check?: ActivityMigrationCheck,
) {
  const { database, backup, revalidate } = fixture;
  const root = `${database}.text`;
  let committed = false;
  const db = yield* Effect.acquireRelease(
    attempt("snapshot", () => new Database(database, { readwrite: true, strict: true })),
    (connection) =>
      Effect.sync(() => {
        connection.close();
      }),
  );
  const { lakeId, version, plans } = yield* attempt("snapshot", () => {
    revalidate();
    // Refuse even an empty existing store. mkdir below is the exclusive creation check.
    if (lstatSync(root, { throwIfNoEntry: false }) !== undefined)
      throw new Error(`text directory already exists: ${root}`);
    const snapshotVersion = dataVersion(db);
    const { lake_id } = Schema.decodeUnknownSync(Schema.Struct({ lake_id: Schema.String }))(
      db.query("SELECT lake_id FROM lake_metadata WHERE singleton = 1").get(),
    );
    return { lakeId: lake_id, version: snapshotVersion, plans: planSnapshot(db) };
  });
  yield* attempt("backup", () => {
    const staging = mkdtempSync(join(dirname(backup), ".activity-backup-"));
    try {
      const copy = join(staging, "world.db");
      db.run("VACUUM INTO ?", [copy]);
      chmodSync(copy, 0o600);
      // Publish the complete backup without overwriting any existing path.
      linkSync(copy, backup);
    } finally {
      rmSync(staging, { recursive: true });
    }
  });
  yield* Effect.acquireRelease(
    attempt("text", () => {
      mkdirSync(root, { mode: 0o700 });
      return lstatSync(root);
    }),
    (owned) =>
      Effect.sync(() => {
        if (committed) return;
        const current = lstatSync(root);
        if (current.dev !== owned.dev || current.ino !== owned.ino)
          throw new Error(`text directory was replaced; will not remove it: ${root}`);
        rmSync(root, { recursive: true });
      }),
  );
  const { verifiedDays, verifiedTokens } = yield* Effect.scoped(copyAndVerify(root, plans));
  const migratedAt = yield* Clock.currentTimeMillis;
  yield* attempt("commit", () => {
    db.transaction(() => {
      revalidate();
      if (dataVersion(db) !== version)
        throw new Error("database changed since the legacy snapshot");
      upgradeActivitySchema(db);
      migrateStreams(db, migratedAt);
      const update = db.query(`
        UPDATE run_activity_events
        SET text_state = ?, text_reason = ?, text_binding = ?, offered_bytes = NULL,
            captured_bytes = ?, excerpt_tokens = ?, duration_ms = ?, source_truncated = ?
        WHERE sequence = ?
      `);
      for (const { row, text, durationMs } of plans) {
        update.run(
          text.state,
          text.state === "gap" ? "not-captured-before-cutover" : null,
          text.state === "stored" ? text.ref.binding : null,
          text.state === "stored" ? text.capturedBytes : 0,
          text.state === "stored" ? excerptTokens(verifiedTokens, row.sequence) : null,
          durationMs,
          row.truncated,
          row.sequence,
        );
      }
      rebuildActivityTotals(db);
      check?.beforeCommit();
    }).immediate();
    committed = true;
  });
  return {
    lakeId,
    database,
    backup,
    textDirectory: root,
    events: plans.length,
    gaps: plans.filter(({ text }) => text.state === "gap").length,
    verifiedDays,
    rollbackLosesPostSwitchWrites: true,
  } satisfies ActivityMigrationResult;
}, Effect.scoped);

const copyAndVerify = Effect.fnUntraced(function* (root: string, plans: readonly EventPlan[]) {
  const store = yield* openActivityTextStore(root);
  const receipts = new Map<number, { excerptTokens: number; storedBytes: number }>();
  const expectedDays = new Map<string, DayCheck>();
  const actualDays = new Map<string, DayCheck>();
  const verifiedTokens = new Map<number, number>();
  for (const { text } of plans) {
    if (text.state !== "stored") continue;
    const written = yield* store.write(text.ref, { kind: "whole", value: text.value }, text.value);
    if (written.state !== "stored")
      return yield* newFailure("text", `worker did not store event ${text.ref.sequence}`);
    receipts.set(text.ref.sequence, written);
    tally(expectedDays, text.ref.day, text.capturedBytes, written.storedBytes);
  }
  for (const { text } of plans) {
    if (text.state !== "stored") continue;
    // The worker only returns a body on a matching binding. Count bytes from the reread body.
    const read = yield* store.read(text.ref);
    const receipt = receipts.get(text.ref.sequence);
    if (
      read.state !== "stored" ||
      read.body.kind !== "whole" ||
      read.body.value !== text.value ||
      Buffer.byteLength(read.body.value) !== text.capturedBytes ||
      read.excerptTokens !== receipt?.excerptTokens ||
      read.storedBytes !== receipt.storedBytes
    )
      return yield* newFailure("text", `worker reread did not match event ${text.ref.sequence}`);
    verifiedTokens.set(text.ref.sequence, read.excerptTokens);
    tally(actualDays, text.ref.day, Buffer.byteLength(read.body.value), read.storedBytes);
  }
  const verifiedDays = [...actualDays.values()].toSorted((a, b) => a.day.localeCompare(b.day));
  const expected = [...expectedDays.values()].toSorted((a, b) => a.day.localeCompare(b.day));
  const status = yield* store.status();
  if (
    !status.available ||
    JSON.stringify(expected) !== JSON.stringify(verifiedDays) ||
    JSON.stringify(status.days.map(({ day }) => day).toSorted()) !==
      JSON.stringify(expected.map(({ day }) => day))
  )
    return yield* newFailure("text", "worker reread did not match per-day counts and bytes");
  return { verifiedDays, verifiedTokens };
});

function attempt<A>(stage: Stage, run: () => A): Effect.Effect<A, ActivityMigrationError> {
  return Effect.try({ try: run, catch: (cause) => new ActivityMigrationError(stage, cause) });
}

function newFailure(stage: Stage, message: string): Effect.Effect<never, ActivityMigrationError> {
  return Effect.fail(new ActivityMigrationError(stage, new Error(message)));
}

function excerptTokens(tokens: ReadonlyMap<number, number>, sequence: number): number {
  const count = tokens.get(sequence);
  if (count === undefined) throw new Error(`event ${sequence} has no verified token receipt`);
  return count;
}

/** Old installations schedule one expiry per stream. Only the periodic sweep exists now. */
function migrateStreams(db: Database, migratedAt: number): void {
  const handler = "agents/activity-expire";
  const invalid = db
    .query(`
    SELECT 1 FROM wakes w
    LEFT JOIN run_activity a ON a.id = json_extract(w.payload, '$.id')
    WHERE w.handler = ? AND (a.id IS NULL OR w.key != 'agents/activity/' || a.id
      OR w.at IS NOT a.expires_at OR a.expired_at IS NOT NULL)
    LIMIT 1
  `)
    .get(handler);
  if (invalid !== null) throw new Error("unexpected legacy Activity expiry schedule");
  db.query(`
    INSERT INTO wake_history(key, generation, status, at)
    SELECT key, generation, 'cancelled', ? FROM wakes WHERE handler = ?
  `).run(migratedAt, handler);
  db.query("DELETE FROM wakes WHERE handler = ?").run(handler);
  // Reconstruct the same scope a new observation gets, using only surviving graph evidence.
  db.run(`
    UPDATE run_activity AS a SET
      expires_at = CASE WHEN expired_at IS NULL THEN NULL ELSE expires_at END,
      tasks = (SELECT json_group_array(to_id ORDER BY to_id) FROM edges
               WHERE from_id = a.run_id AND relation = 'serves'),
      seat = (SELECT json_extract(value, '$') FROM attributes
              WHERE node_id = a.run_id AND key = 'agent/seat' AND json_type(value) = 'text'),
      repo = COALESCE(
        (SELECT json_extract(value, '$.repo') FROM attributes
         WHERE node_id = a.run_id AND key = 'agent/context' AND json_type(value, '$.repo') = 'text'),
        (SELECT CASE WHEN count(DISTINCT repo.value) = 1 THEN min(repo.value) END
         FROM edges e JOIN attributes t ON t.node_id = e.to_id AND t.key = 'work/repos',
              json_each(t.value) repo
         WHERE e.from_id = a.run_id AND e.relation = 'serves' AND repo.type = 'text')
      )
  `);
}

function dataVersion(db: Database): number {
  return Schema.decodeUnknownSync(Schema.Struct({ data_version: Schema.Finite }))(
    db.query("PRAGMA data_version").get(),
  ).data_version;
}

function planSnapshot(db: Database): EventPlan[] {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(run_activity_events)").all();
  if (
    !columns.some(({ name }) => name === "summary") ||
    columns.some(({ name }) => name === "text_state") ||
    db
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'run_activity_search'")
      .get() === null
  )
    throw new Error(
      "expected the legacy Activity summary and FTS schema, not a candidate or partial schema",
    );
  const starts = new Map<string, { row: LegacyRow; ended: boolean }>();
  return decodeRows(
    db
      .query(`
    SELECT sequence, activity_id, at, kind, call_id, summary, truncated
    FROM run_activity_events
    ORDER BY sequence
  `)
      .all(),
  ).map((row) => {
    const key = JSON.stringify([row.activity_id, row.call_id]);
    const start = row.kind === "tool-ended" && row.call_id !== null ? starts.get(key) : undefined;
    if (row.kind === "tool-started" && row.call_id !== null) starts.set(key, { row, ended: false });
    const durationMs =
      start !== undefined && !start.ended && row.at >= start.row.at ? row.at - start.row.at : null;
    // Duplicate old endings still carry the re-sent input, not a second duration or output.
    if (start !== undefined) start.ended = true;
    let text: TextPlan;
    if (row.kind === "tool-ended" && (row.summary === "" || row.summary === start?.row.summary))
      text = { state: "gap" };
    else if (row.summary !== "") {
      text = {
        state: "stored",
        ref: {
          sequence: row.sequence,
          day: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(row.at)),
          binding: randomUUID(),
        },
        value: row.summary,
        capturedBytes: Buffer.byteLength(row.summary),
      };
    } else if (row.kind === "message" || row.kind === "tool-started") text = { state: "empty" };
    else text = { state: "none" };
    return { row, text, durationMs };
  });
}

function tally(
  days: Map<string, DayCheck>,
  day: string,
  capturedBytes: number,
  storedBytes: number,
) {
  const current = days.get(day) ?? { day, texts: 0, capturedBytes: 0, storedBytes: 0 };
  current.texts++;
  current.capturedBytes += capturedBytes;
  current.storedBytes += storedBytes;
  days.set(day, current);
}

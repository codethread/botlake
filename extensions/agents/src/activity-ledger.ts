import type { Database } from "bun:sqlite";

import { Fault, sql } from "@botlake/core";
import type { RunUsage } from "@botlake/native-session";
import * as Schema from "effect/Schema";

import type { TokenCounts } from "./codex-estimates.ts";

const dayMs = 86_400_000;
const stringArray = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
// The current session figure is replaceable even if a later message reports its own usage.
const retirableEvent = sql`NOT (
  event.kind = 'usage' AND stream.ended_at IS NULL AND (
    event.sequence = (
      SELECT MAX(usage.sequence) FROM run_activity_events AS usage
      WHERE usage.activity_id = stream.id AND usage.kind = 'usage'
    ) OR event.sequence = COALESCE((
      SELECT MAX(usage.sequence) FROM run_activity_events AS usage
      WHERE usage.activity_id = stream.id AND usage.kind = 'usage'
        AND json_extract(usage.usage, '$.scope') = 'session'
    ), 0)
  )
)`;

interface ActivityCoordinates {
  activityId: string;
  /** Provider and native session are part of the key supplied by the caller. */
  eventKey: string | null;
  /** Earlier of source time and receipt, or receipt alone when source time is unknown. */
  at: number;
  receivedAt: number;
  turnId: string | null;
}

type ActivityTextInput =
  | { state: "none" | "empty" }
  | { state: "pending"; binding: string }
  | { state: "gap"; reason: string; binding: null };

export interface ActivityEventInput extends ActivityCoordinates {
  kind:
    | "tool-started"
    | "tool-ended"
    | "message"
    | "session-started"
    | "session-ended"
    | "turn-started"
    | "turn-ended";
  callId: string | null;
  tool: string | null;
  role: "user" | "assistant" | null;
  outcome: "completed" | "failed" | "cancelled" | null;
  model: string | null;
  truncated: boolean;
  capTruncated: boolean;
  sourceTruncated: boolean | null;
  offeredBytes: number | null;
  capturedBytes: number;
  text: ActivityTextInput;
}

export interface ActivityUsageInput extends ActivityCoordinates {
  /** The adjusted report belonging to this invocation, never the raw cumulative total. */
  usage: RunUsage;
  /** Optional raw harness session total used only as the next invocation's baseline. */
  rawCumulative?: RunUsage;
}

export type ActivityAppendResult =
  | { kind: "accepted"; sequence: number }
  | { kind: "repeat" }
  | { kind: "late"; day: number };

export interface ActivityTextReference {
  sequence: number;
  binding: string;
}

export type ActivityTextSettlement = ActivityTextReference &
  ({ state: "stored"; excerptTokens: number } | { state: "gap"; reason: string });

export type ActivityRedaction =
  | ({ kind: "hidden-erase-pending"; at: number } & ActivityTextReference)
  | { kind: "already-redacted" | "no-text" | "no-longer-retained" | "unknown" };

export interface ActivityRemoval {
  day: number;
  deleted: number;
}

export interface ActivityTotalsFilter {
  /** Inclusive lower and exclusive upper bound on the UTC day, in epoch milliseconds. */
  sinceDay?: number;
  /** Shared bucket offset for the two lists. Omitted limit means an unbounded internal read. */
  after?: number;
  limit?: number;
  untilDay?: number;
  activityId?: string;
  run?: string;
  provider?: string;
  identity?: string | null;
  seat?: string | null;
  task?: string;
  repo?: string | null;
  model?: string | null;
  tool?: string | null;
  kind?: ActivityEventInput["kind"];
  role?: ActivityEventInput["role"];
  field?: "input" | "output" | "error" | "message";
  outcome?: ActivityEventInput["outcome"];
}

interface DailyStream {
  day: number;
  activityId: string;
  run: string;
  provider: string;
  identity: string | null;
  seat: string | null;
  repo: string | null;
  tasks: readonly string[];
  shared: boolean;
}

interface ActivityDailyEvents extends DailyStream {
  kind: ActivityEventInput["kind"];
  model: string | null;
  tool: string | null;
  role: ActivityEventInput["role"];
  outcome: ActivityEventInput["outcome"];
  events: number;
  offeredBytes: number | null;
  offeredKnown: number;
  capturedBytes: number;
  excerptTokens: number | null;
  excerptCounted: number;
  durationMs: number | null;
  durationKnown: number;
  clipped: number;
  gaps: number;
  redacted: number;
}

interface ActivityDailyUsage extends DailyStream {
  source: "reported" | "estimated";
  models: readonly string[];
  observations: number;
  inputTokens: number | null;
  inputKnown: number;
  outputTokens: number | null;
  outputKnown: number;
  cacheReadTokens: number | null;
  cacheReadKnown: number;
  cacheWriteTokens: number | null;
  cacheWriteKnown: number;
  totalTokens: number | null;
  totalKnown: number;
  amount: number | null;
  amountKnown: number;
  currency: string | null;
}

export interface ActivityTotals {
  events: ActivityDailyEvents[];
  usage: ActivityDailyUsage[];
  nextCursor: number | null;
}

/** Normal startup creates fresh Activity SQL or refuses legacy SQL without changing it. */
export function initializeActivityLedger(db: Database): void {
  db.transaction(() => {
    const shape = activitySchema(db);
    if (shape === "ledger") return;
    if (shape !== "fresh")
      throw new Fault(
        "activity-legacy",
        "Activity uses legacy storage. Stop the lake and run the explicit Activity migration before starting it.",
      );
    createActivityBase(db);
    addLedgerSchema(db);
  }).immediate();
}

/** Only the stopped migration may strip excerpts, after it verifies the copy. */
export function upgradeActivitySchema(db: Database): void {
  requireTransaction(db);
  if (activitySchema(db) !== "legacy")
    throw new Fault(
      "activity-migration",
      "Expected the legacy Activity schema in the stopped database",
    );
  db.run(sql`
    DROP TRIGGER run_activity_search_insert;
    DROP TRIGGER run_activity_search_delete;
    DROP TABLE run_activity_search;
    ALTER TABLE run_activity_events DROP COLUMN summary;
  `);
  addLedgerSchema(db);
  db.run(sql`UPDATE run_activity_events SET received_at = at`);
}

/** Build initial totals after migration fills the text metadata. Never run after removal. */
export function rebuildActivityTotals(db: Database): void {
  requireTransaction(db);
  if (db.query(sql`SELECT 1 FROM run_activity_days WHERE removed = 1 LIMIT 1`).get() !== null)
    throw new Fault(
      "activity-migration",
      "Cannot rebuild durable totals from rows after Activity removal",
    );
  db.run(sql`
    DELETE FROM run_activity_event_daily;
    DELETE FROM run_activity_usage_daily;
    DELETE FROM run_activity_estimate_daily;
    INSERT INTO run_activity_days(day) SELECT DISTINCT day FROM run_activity_events WHERE true
      ON CONFLICT(day) DO NOTHING;
    INSERT INTO run_activity_days(day)
      SELECT DISTINCT ${utcDay("at")} FROM run_activity_estimates WHERE true ON CONFLICT(day) DO NOTHING;
  `);
  countEvents(db, sql`kind <> 'usage'`, []);
  countReportedUsage(db, sql`kind = 'usage'`, [], 1);
  countEstimates(db, "1", []);
}

export function appendActivityEvent(db: Database, event: ActivityEventInput): ActivityAppendResult {
  requireTransaction(db);
  const refusal = checkAppend(db, event);
  if (refusal !== null) return refusal;
  const result = db
    .query<
      { sequence: number },
      [
        string,
        number,
        number,
        string | null,
        ActivityEventInput["kind"],
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        number,
        number,
        number | null,
        string,
        string | null,
        string | null,
        number | null,
        number,
      ]
    >(sql`
    INSERT INTO run_activity_events(
      activity_id, at, received_at, event_key, kind, turn_id, call_id, tool, role, outcome,
      model, truncated, cap_truncated, source_truncated, text_state, text_reason, text_binding,
      offered_bytes, captured_bytes, duration_ms
    )
    SELECT incoming.*, CASE WHEN incoming.kind = 'tool-ended' THEN (
      SELECT CASE WHEN incoming.received_at >= start.received_at
        THEN incoming.received_at - start.received_at END
      FROM run_activity_events AS start
      WHERE start.activity_id = incoming.activity_id AND start.call_id = incoming.call_id
        AND start.kind = 'tool-started'
      ORDER BY start.sequence DESC LIMIT 1
    ) END
    FROM (
      SELECT ? AS activity_id, ? AS at, ? AS received_at, ? AS event_key, ? AS kind,
        ? AS turn_id, ? AS call_id, ? AS tool, ? AS role, ? AS outcome, ? AS model,
        ? AS truncated, ? AS cap_truncated, ? AS source_truncated, ? AS text_state,
        ? AS text_reason, ? AS text_binding, ? AS offered_bytes, ? AS captured_bytes
    ) AS incoming
    RETURNING sequence
  `)
    .get(
      event.activityId,
      event.at,
      event.receivedAt,
      event.eventKey,
      event.kind,
      event.turnId,
      event.callId,
      event.tool,
      event.role,
      event.outcome,
      event.model,
      Number(event.truncated),
      Number(event.capTruncated),
      event.sourceTruncated === null ? null : Number(event.sourceTruncated),
      event.text.state,
      event.text.state === "gap" ? event.text.reason : null,
      event.text.state === "pending" ? event.text.binding : null,
      event.offeredBytes,
      event.capturedBytes,
    );
  if (result === null) throw new Error("Activity insert did not return a sequence");
  countEvents(db, sql`sequence = ?`, [result.sequence]);
  recordAppend(db, event, 1);
  return { kind: "accepted", sequence: result.sequence };
}

/** Record observed estimate coverage and its daily measure in the same ledger transaction. */
export function appendActivityEstimate(
  db: Database,
  input: {
    activityId: string;
    at: number;
    turnId: string | null;
    model: string | null;
    tokens: TokenCounts;
    usd: number | null;
    rateDate: string;
  },
): void {
  requireTransaction(db);
  const day = Math.floor(input.at / dayMs) * dayMs;
  db.query(sql`INSERT INTO run_activity_days(day) VALUES (?) ON CONFLICT(day) DO NOTHING`).run(day);
  const { tokens } = input;
  const inserted = db
    .query<{ id: number }, Binding[]>(sql`
    INSERT INTO run_activity_estimates(activity_id, at, turn_id, model,
      input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens, usd, rate_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid AS id
  `)
    .get(
      input.activityId,
      input.at,
      input.turnId,
      input.model,
      tokens.inputTokens,
      tokens.cacheReadTokens,
      tokens.cacheWriteTokens,
      tokens.outputTokens,
      tokens.totalTokens,
      input.usd,
      input.rateDate,
    );
  if (inserted === null) throw new Error("Activity estimate did not return its row ID");
  countEstimates(db, "rowid = ?", [inserted.id]);
  // An existing open report can supply historical unpriced coverage, even once its day's detail is gone.
  db.query(sql`
    DELETE FROM run_activity_estimates WHERE rowid = ?
      AND EXISTS (SELECT 1 FROM run_activity_days WHERE day = ? AND removed = 1)
  `).run(inserted.id, day);
}

export function readActivityEstimatedCost(db: Database, stream: string) {
  const row = db
    .query<{ amount: number | null; partial: number }, [string]>(sql`
    SELECT SUM(CASE WHEN amount_known > 0 THEN amount END) AS amount,
      COALESCE(MAX(observations > amount_known), 0) AS partial
    FROM run_activity_estimate_daily WHERE activity_id = ?
  `)
    .get(stream);
  if (row === null) throw new Error("Activity estimated cost aggregate missing");
  return row.amount === null
    ? null
    : { amount: row.amount, currency: "USD" as const, partial: row.partial !== 0 };
}

/** A repeated replacement cannot restore a superseded session figure. */
export function replaceActivityUsage(
  db: Database,
  input: ActivityUsageInput,
): ActivityAppendResult {
  requireTransaction(db);
  const refusal = checkAppend(db, input);
  if (refusal !== null) return refusal;
  let added = 1;
  if (input.usage.scope === "session") {
    const previous = sql`activity_id = ? AND kind = 'usage' AND json_extract(usage, '$.scope') = 'session'`;
    countReportedUsage(db, previous, [input.activityId], -1);
    db.query(sql`
      INSERT INTO run_activity_superseded_usage(event_key, activity_id, day)
      SELECT events.event_key, events.activity_id, events.day
      FROM run_activity_events AS events JOIN run_activity_days AS days USING(day)
      WHERE events.activity_id = ? AND events.kind = 'usage'
        AND json_extract(events.usage, '$.scope') = 'session' AND events.event_key IS NOT NULL AND days.removed = 0
    `).run(input.activityId);
    added -= db
      .query(sql`DELETE FROM run_activity_events WHERE ${previous}`)
      .run(input.activityId).changes;
  }
  if (input.rawCumulative !== undefined) {
    db.query(sql`
      INSERT INTO run_activity_totals(activity_id, usage) VALUES (?, ?)
      ON CONFLICT(activity_id) DO UPDATE SET usage = excluded.usage
    `).run(input.activityId, JSON.stringify(input.rawCumulative));
  }
  const result = db
    .query<
      { sequence: number },
      [string, number, number, string | null, string | null, string]
    >(sql`
    INSERT INTO run_activity_events(activity_id, at, received_at, event_key, kind, turn_id, truncated, usage)
    VALUES (?, ?, ?, ?, 'usage', ?, 0, ?)
    RETURNING sequence
  `)
    .get(
      input.activityId,
      input.at,
      input.receivedAt,
      input.eventKey,
      input.turnId,
      JSON.stringify(input.usage),
    );
  if (result === null) throw new Error("Activity usage insert did not return a sequence");
  countReportedUsage(db, sql`sequence = ?`, [result.sequence], 1);
  recordAppend(db, input, added);
  return { kind: "accepted", sequence: result.sequence };
}

/** Only a matching pending capture can publish a completion or a gap. */
export function settleActivityText(db: Database, input: ActivityTextSettlement): boolean {
  requireTransaction(db);
  const changed = db
    .query<{ sequence: number }, [string, string | null, number | null, number, string]>(sql`
    UPDATE run_activity_events SET text_state = ?, text_reason = ?, excerpt_tokens = ?
    WHERE sequence = ? AND text_binding = ? AND text_state = 'pending'
    RETURNING sequence
  `)
    .get(
      input.state,
      input.state === "gap" ? input.reason : null,
      input.state === "stored" ? input.excerptTokens : null,
      input.sequence,
      input.binding,
    );
  if (changed === null) return false;
  adjustEventText(db, input.sequence, {
    tokens: input.state === "stored" ? input.excerptTokens : 0,
    counted: Number(input.state === "stored"),
    gaps: Number(input.state === "gap"),
    redacted: 0,
  });
  return true;
}

/** Hide text before any asynchronous erase request; retries return the same outstanding work. */
export function redactActivityEvent(db: Database, sequence: number): ActivityRedaction {
  requireTransaction(db);
  const row = db
    .query<
      {
        at: number;
        text_state: string;
        text_binding: string | null;
        erase_pending: number;
      },
      [number]
    >(sql`
    SELECT at, text_state, text_binding, erase_pending FROM run_activity_events WHERE sequence = ?
  `)
    .get(sequence);
  if (row === null) return { kind: activityEventAbsence(db, sequence) };
  if (row.text_state === "redacted" && row.erase_pending === 0) return { kind: "already-redacted" };
  if (row.text_binding === null) return { kind: "no-text" };
  if (row.text_state !== "redacted") {
    db.query(sql`
      UPDATE run_activity_events
      SET text_state = 'redacted', text_reason = NULL, erase_pending = 1 WHERE sequence = ?
    `).run(sequence);
    adjustEventText(db, sequence, {
      tokens: 0,
      counted: 0,
      gaps: row.text_state === "gap" ? -1 : 0,
      redacted: 1,
    });
  }
  return { kind: "hidden-erase-pending", sequence, at: row.at, binding: row.text_binding };
}

export function confirmActivityErased(
  db: Database,
  { sequence, binding }: ActivityTextReference,
): boolean {
  requireTransaction(db);
  return (
    db
      .query(sql`
    UPDATE run_activity_events SET erase_pending = 0
    WHERE sequence = ? AND text_binding = ? AND text_state = 'redacted' AND erase_pending = 1
  `)
      .run(sequence, binding).changes === 1
  );
}

export function activityCutoff(db: Database): number | null {
  const row = db
    .query<{ cutoff: number }, []>(sql`SELECT cutoff FROM run_activity_policy WHERE id = 1`)
    .get();
  return row === null ? null : row.cutoff;
}

export function advanceActivityCutoff(db: Database, cutoff: number): number {
  requireTransaction(db);
  const row = db
    .query<{ cutoff: number }, [number]>(sql`
    INSERT INTO run_activity_policy(id, cutoff) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET cutoff = MAX(cutoff, excluded.cutoff)
    RETURNING cutoff
  `)
    .get(cutoff);
  if (row === null) throw new Error("Activity cutoff update did not return a value");
  return row.cutoff;
}

/** Remove one whole due day (oldest first), preserving the latest open usage and its baseline. */
export function removeNextActivityDay(db: Database): ActivityRemoval | null {
  requireTransaction(db);
  const cutoff = activityCutoff(db);
  if (cutoff === null) return null;
  const row = db
    .query<{ day: number }, [number]>(sql`
    SELECT days.day FROM run_activity_days AS days
    WHERE days.day <= ? AND (days.removed = 0 OR EXISTS (
      SELECT 1 FROM run_activity_events AS event JOIN run_activity AS stream ON stream.id = event.activity_id
      WHERE event.day = days.day AND ${retirableEvent}
    ))
    ORDER BY days.day LIMIT 1
  `)
    .get(cutoff - (dayMs - 1));
  if (row === null) return null;
  const { day } = row;
  db.query(sql`
    WITH pending AS MATERIALIZED (
      SELECT activity_id, kind, model, tool, role, outcome, COUNT(*) AS gaps
      FROM run_activity_events WHERE day = ? AND text_state = 'pending'
      GROUP BY activity_id, kind, model, tool, role, outcome
    )
    UPDATE run_activity_event_daily AS totals SET gaps = totals.gaps + pending.gaps
    FROM pending WHERE totals.day = ? AND ${sameEventBucket("totals", "pending")}
  `).run(day, day);
  db.query(sql`
    WITH retiring AS MATERIALIZED (
      SELECT event.sequence
      FROM run_activity_events AS event JOIN run_activity AS stream ON stream.id = event.activity_id
      WHERE event.day = ? AND ${retirableEvent}
    ), runs AS (
      SELECT sequence, sequence - ROW_NUMBER() OVER (ORDER BY sequence) AS island FROM retiring
    )
    INSERT INTO run_activity_removals(day, first_sequence, last_sequence)
    SELECT ?, MIN(sequence), MAX(sequence) FROM runs GROUP BY island
  `).run(day, day);
  const { changes: deleted } = db
    .query(sql`
    DELETE FROM run_activity_events
    WHERE day = ? AND EXISTS (
      SELECT 1 FROM run_activity_removals AS removed
      WHERE removed.day = ? AND sequence BETWEEN removed.first_sequence AND removed.last_sequence
    )
  `)
    .run(day, day);
  db.query(sql`DELETE FROM run_activity_superseded_usage WHERE day = ?`).run(day);
  db.query(sql`DELETE FROM run_activity_estimates WHERE at >= ? AND at < ?`).run(day, day + dayMs);
  db.query(sql`UPDATE run_activity_days SET removed = 1 WHERE day = ?`).run(day);
  return { day, deleted };
}

/** Every marked day is safe to sweep again, including after restart. */
export function removedActivityDays(db: Database): number[] {
  return db
    .query<{ day: number }, []>(sql`
    SELECT day FROM run_activity_days WHERE removed = 1 ORDER BY day
  `)
    .all()
    .map((row) => row.day);
}

export function activityEventAbsence(
  db: Database,
  sequence: number,
): "unknown" | "no-longer-retained" {
  const row = db
    .query<{ removed: 0 | 1 }, [number, number]>(sql`
    SELECT last_sequence >= ? AS removed FROM run_activity_removals
    WHERE first_sequence <= ? ORDER BY first_sequence DESC LIMIT 1
  `)
    .get(sequence, sequence);
  return row?.removed === 1 ? "no-longer-retained" : "unknown";
}

/** The caller has proved the stream was isolated and empty; it was never retained history. */
export function discardActivityStream(db: Database, activityId: string): void {
  requireTransaction(db);
  if (
    db
      .query(sql`
    SELECT 1 FROM run_activity_days AS days
    JOIN run_activity_event_daily AS totals USING(day)
    WHERE days.removed = 1 AND totals.activity_id = ? LIMIT 1
  `)
      .get(activityId) !== null
  )
    throw new Fault(
      "activity-discard",
      "Cannot discard a stream after its Activity day was removed",
    );
  db.query(sql`DELETE FROM run_activity_events WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_event_daily WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_usage_daily WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_estimate_daily WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_superseded_usage WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_estimates WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity_totals WHERE activity_id = ?`).run(activityId);
  db.query(sql`DELETE FROM run_activity WHERE id = ?`).run(activityId);
}

/** A task match selects its stream once, even when the header lists several task links. */
export function readActivityTotals(
  db: Database,
  filter: ActivityTotalsFilter = {},
): ActivityTotals {
  const after = filter.after ?? 0;
  const limit = filter.limit === undefined ? -1 : filter.limit + 1;
  const stream = sql`
    totals.day, totals.activity_id AS activityId, stream.run_id AS run,
    stream.provider, stream.identity, stream.seat, stream.repo, stream.tasks
  `;
  const from = sql`JOIN run_activity AS stream ON stream.id = totals.activity_id`;
  const [shared, sharedBindings] = totalsWhere([
    ["totals.day >= ?", filter.sinceDay],
    ["totals.day < ?", filter.untilDay],
    ["stream.id = ?", filter.activityId],
    ["stream.run_id = ?", filter.run],
    ["stream.provider = ?", filter.provider],
    ["stream.identity IS ?", filter.identity],
    ["stream.seat IS ?", filter.seat],
    ["stream.repo IS ?", filter.repo],
    ["EXISTS (SELECT 1 FROM json_each(stream.tasks) WHERE value = ?)", filter.task],
  ]);
  const [eventScope, eventBindings] = totalsWhere([
    ["totals.model IS ?", filter.model],
    ["totals.tool IS ?", filter.tool],
    ["totals.kind = ?", filter.kind],
    ["totals.role IS ?", filter.role],
    ["totals.outcome IS ?", filter.outcome],
    [
      sql`(CASE totals.kind WHEN 'tool-started' THEN 'input' WHEN 'message' THEN 'message'
      WHEN 'tool-ended' THEN CASE totals.outcome WHEN 'completed' THEN 'output' ELSE 'error' END END) = ?`,
      filter.field,
    ],
  ]);
  const eventRows = db
    .query<WithTaskJson<ActivityDailyEvents>, Binding[]>(sql`
    SELECT ${stream}, totals.kind, totals.model, totals.tool, totals.role, totals.outcome,
      totals.events, totals.captured_bytes AS capturedBytes, totals.clipped, totals.gaps, totals.redacted,
      ${quantity("offered_bytes", "offered_known", "offeredBytes", "offeredKnown")},
      ${quantity("excerpt_tokens", "excerpt_counted", "excerptTokens", "excerptCounted")},
      ${quantity("duration_ms", "duration_known", "durationMs", "durationKnown")}
    FROM run_activity_event_daily AS totals ${from}
    WHERE ${shared} AND ${eventScope}
    ORDER BY totals.day, stream.id, totals.kind, totals.model, totals.tool, totals.role, totals.outcome
    LIMIT ? OFFSET ?
  `)
    .all(...sharedBindings, ...eventBindings, limit, after);
  const events = eventRows.map((row) => withTasks(row));
  // No reported or estimated spend is attributed to an event, tool, outcome, or model.
  if (eventBindings.length > 0) return totalsPage(events, [], after, filter.limit);
  const usage = db
    .query<Omit<WithTaskJson<ActivityDailyUsage>, "models"> & { models: string }, Binding[]>(sql`
    WITH amounts AS (
      SELECT day, activity_id, 'reported' AS source, currency, observations,
        input_tokens, input_known, output_tokens, output_known, cache_read_tokens, cache_read_known,
        cache_write_tokens, cache_write_known, total_tokens, total_known, amount, amount_known
      FROM run_activity_usage_daily
      UNION ALL
      SELECT day, activity_id, 'estimated', 'USD', observations,
        input_tokens, input_known, output_tokens, output_known, cache_read_tokens, cache_read_known,
        cache_write_tokens, cache_write_known, total_tokens, total_known, amount, amount_known
      FROM run_activity_estimate_daily
    )
    SELECT ${stream}, totals.source, totals.currency, totals.observations,
      ${quantity("input_tokens", "input_known", "inputTokens", "inputKnown")},
      ${quantity("output_tokens", "output_known", "outputTokens", "outputKnown")},
      ${quantity("cache_read_tokens", "cache_read_known", "cacheReadTokens", "cacheReadKnown")},
      ${quantity("cache_write_tokens", "cache_write_known", "cacheWriteTokens", "cacheWriteKnown")},
      ${quantity("total_tokens", "total_known", "totalTokens", "totalKnown")},
      ${quantity("amount", "amount_known", "amount", "amountKnown")},
      (
        SELECT json_group_array(models.model) FROM (
          SELECT DISTINCT events.model FROM run_activity_event_daily AS events
          WHERE events.activity_id = totals.activity_id AND events.model IS NOT NULL ORDER BY events.model
        ) AS models
      ) AS models
    FROM amounts AS totals ${from}
    WHERE ${shared} ORDER BY totals.day, stream.id, totals.source, totals.currency
    LIMIT ? OFFSET ?
  `)
    .all(...sharedBindings, limit, after)
    .map((row) => ({ ...withTasks(row), models: stringArray(row.models) }));
  return totalsPage(events, usage, after, filter.limit);
}

// -- SQL implementation --

function totalsPage(
  events: ActivityDailyEvents[],
  usage: ActivityDailyUsage[],
  after: number,
  limit: number | undefined,
): ActivityTotals {
  if (limit === undefined || (events.length <= limit && usage.length <= limit))
    return { events, usage, nextCursor: null };
  return {
    events: events.slice(0, limit),
    usage: usage.slice(0, limit),
    nextCursor: after + limit,
  };
}

type Binding = number | string | null;
type WithTaskJson<T> = Omit<T, "tasks" | "shared"> & { tasks: string };

function withTasks<T extends { tasks: string }>(row: T) {
  const tasks = stringArray(row.tasks);
  return { ...row, tasks, shared: new Set(tasks).size > 1 };
}

function totalsWhere(
  conditions: [condition: string, value: Binding | undefined][],
): [conditions: string, bindings: Binding[]] {
  const active = conditions.filter((entry): entry is [string, Binding] => entry[1] !== undefined);
  return [
    active.length === 0 ? "1" : active.map(([condition]) => condition).join(" AND "),
    active.map(([, value]) => value),
  ];
}

function quantity(column: string, known: string, valueAlias: string, knownAlias: string): string {
  return sql`CASE WHEN totals.${known} > 0 THEN totals.${column} END AS ${valueAlias}, totals.${known} AS ${knownAlias}`;
}

function utcDay(column: string): string {
  return sql`${column} - ((${column} % ${dayMs} + ${dayMs}) % ${dayMs})`;
}

function requireTransaction(db: Database): void {
  if (!db.inTransaction)
    throw new Fault(
      "transaction",
      "Activity ledger mutations require a synchronous write transaction",
    );
}

function activitySchema(db: Database): "fresh" | "legacy" | "ledger" | "unsupported" {
  const tables = new Set(
    db
      .query<{ name: string }, []>(sql`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'run_activity*'
  `)
      .all()
      .map(({ name }) => name),
  );
  if (tables.size === 0) return "fresh";
  const columns = new Set(
    db
      .query<{ name: string }, []>(sql`
    SELECT name FROM pragma_table_info('run_activity_events')
  `)
      .all()
      .map(({ name }) => name),
  );
  const base = [
    "run_activity",
    "run_activity_totals",
    "run_activity_estimates",
    "run_activity_events",
  ];
  if (!base.every((name) => tables.has(name))) return "unsupported";
  if (columns.has("summary"))
    return !columns.has("text_state") && tables.has("run_activity_search")
      ? "legacy"
      : "unsupported";
  const ledger = [
    "run_activity_event_daily",
    "run_activity_usage_daily",
    "run_activity_estimate_daily",
    "run_activity_days",
    "run_activity_policy",
    "run_activity_removals",
    "run_activity_superseded_usage",
  ];
  return columns.has("text_state") &&
    !tables.has("run_activity_search") &&
    ledger.every((name) => tables.has(name))
    ? "ledger"
    : "unsupported";
}

function createActivityBase(db: Database): void {
  db.run(sql`
    CREATE TABLE run_activity (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, invocation TEXT, identity TEXT,
      provider TEXT NOT NULL, session_id TEXT, session_path TEXT,
      capabilities TEXT NOT NULL DEFAULT '[]', started_at INTEGER NOT NULL,
      last_observed_at INTEGER, ended_at INTEGER, expires_at INTEGER,
      expired_at INTEGER, event_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX run_activity_runs ON run_activity(run_id);
    CREATE INDEX run_activity_identities ON run_activity(identity);
    CREATE INDEX run_activity_sessions ON run_activity(session_id);
    -- Raw cumulative figures are only baselines, not ledger contributions.
    CREATE TABLE run_activity_totals (
      activity_id TEXT PRIMARY KEY REFERENCES run_activity(id), usage TEXT NOT NULL
    );
    CREATE TABLE run_activity_estimates (
      activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
      turn_id TEXT, model TEXT, input_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
      usd REAL, rate_date TEXT NOT NULL
    );
    CREATE INDEX run_activity_estimates_stream_turn ON run_activity_estimates(activity_id, turn_id);
    CREATE INDEX run_activity_estimates_time ON run_activity_estimates(at);
    CREATE TABLE run_activity_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
      kind TEXT NOT NULL, turn_id TEXT, call_id TEXT, tool TEXT, role TEXT,
      outcome TEXT, truncated INTEGER NOT NULL, usage TEXT
    );
    CREATE INDEX run_activity_page ON run_activity_events(activity_id, sequence);
    CREATE INDEX run_activity_calls ON run_activity_events(activity_id, call_id, kind);
  `);
}

function addLedgerSchema(db: Database): void {
  db.run(sql`
    ALTER TABLE run_activity ADD COLUMN seat TEXT;
    ALTER TABLE run_activity ADD COLUMN repo TEXT;
    ALTER TABLE run_activity ADD COLUMN late_usage_refusals INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE run_activity ADD COLUMN tasks TEXT NOT NULL DEFAULT '[]' CHECK (json_type(tasks) = 'array');
    ALTER TABLE run_activity ADD COLUMN audience TEXT NOT NULL DEFAULT 'unknown';
    ALTER TABLE run_activity_events ADD COLUMN event_key TEXT;
    ALTER TABLE run_activity_events ADD COLUMN model TEXT CHECK (model IS NOT '');
    ALTER TABLE run_activity_events ADD COLUMN text_state TEXT NOT NULL DEFAULT 'none'
      CHECK (text_state IN ('none', 'empty', 'pending', 'stored', 'redacted', 'gap'));
    ALTER TABLE run_activity_events ADD COLUMN text_reason TEXT
      CHECK ((text_state = 'gap') = (text_reason IS NOT NULL) AND text_reason IS NOT '');
    ALTER TABLE run_activity_events ADD COLUMN text_binding TEXT
      CHECK ((text_state NOT IN ('pending', 'stored', 'redacted') OR text_binding IS NOT NULL)
        AND text_binding IS NOT '');
    ALTER TABLE run_activity_events ADD COLUMN offered_bytes INTEGER CHECK (offered_bytes >= 0);
    ALTER TABLE run_activity_events ADD COLUMN captured_bytes INTEGER NOT NULL DEFAULT 0 CHECK (captured_bytes >= 0);
    ALTER TABLE run_activity_events ADD COLUMN excerpt_tokens INTEGER CHECK (excerpt_tokens >= 0);
    ALTER TABLE run_activity_events ADD COLUMN duration_ms INTEGER CHECK (duration_ms >= 0);
    ALTER TABLE run_activity_events ADD COLUMN erase_pending INTEGER NOT NULL DEFAULT 0
      CHECK (erase_pending IN (0, 1) AND (erase_pending = 0 OR text_state = 'redacted'));
    ALTER TABLE run_activity_events ADD COLUMN cap_truncated INTEGER NOT NULL DEFAULT 0 CHECK (cap_truncated IN (0, 1));
    ALTER TABLE run_activity_events ADD COLUMN source_truncated INTEGER CHECK (source_truncated IN (0, 1));
    ALTER TABLE run_activity_events ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE run_activity_events ADD COLUMN day INTEGER GENERATED ALWAYS AS (${utcDay("at")}) VIRTUAL;
    CREATE UNIQUE INDEX run_activity_repeat ON run_activity_events(event_key) WHERE event_key IS NOT NULL;
    CREATE INDEX run_activity_event_day ON run_activity_events(day, sequence);
    CREATE INDEX run_activity_event_usage ON run_activity_events(activity_id, sequence) WHERE kind = 'usage';

    CREATE TABLE run_activity_days (
      day INTEGER PRIMARY KEY, removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
      late_refusals INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE run_activity_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1), cutoff INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE run_activity_removals (
      day INTEGER NOT NULL REFERENCES run_activity_days(day),
      first_sequence INTEGER PRIMARY KEY, last_sequence INTEGER NOT NULL CHECK (last_sequence >= first_sequence)
    ) STRICT;
    CREATE INDEX run_activity_removals_day ON run_activity_removals(day, first_sequence);
    CREATE TABLE run_activity_superseded_usage (
      event_key TEXT PRIMARY KEY NOT NULL, activity_id TEXT NOT NULL REFERENCES run_activity(id),
      day INTEGER NOT NULL REFERENCES run_activity_days(day)
    ) STRICT;
    CREATE INDEX run_activity_superseded_day ON run_activity_superseded_usage(day);

    CREATE TABLE run_activity_event_daily (
      day INTEGER NOT NULL REFERENCES run_activity_days(day), activity_id TEXT NOT NULL REFERENCES run_activity(id),
      kind TEXT NOT NULL, model TEXT CHECK (model IS NOT ''), tool TEXT CHECK (tool IS NOT ''),
      role TEXT CHECK (role IS NOT ''), outcome TEXT CHECK (outcome IS NOT ''),
      events INTEGER NOT NULL, offered_bytes INTEGER NOT NULL, offered_known INTEGER NOT NULL,
      captured_bytes INTEGER NOT NULL, excerpt_tokens INTEGER NOT NULL, excerpt_counted INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL, duration_known INTEGER NOT NULL, clipped INTEGER NOT NULL,
      gaps INTEGER NOT NULL, redacted INTEGER NOT NULL
    ) STRICT;
    -- SQLite UNIQUE treats NULLs as distinct; these dimension values are nonempty when known.
    CREATE UNIQUE INDEX run_activity_event_daily_bucket ON run_activity_event_daily(
      day, activity_id, kind, COALESCE(model, ''), COALESCE(tool, ''), COALESCE(role, ''), COALESCE(outcome, '')
    );
    CREATE INDEX run_activity_event_daily_stream ON run_activity_event_daily(activity_id, day);
    CREATE TABLE run_activity_estimate_daily (
      day INTEGER NOT NULL REFERENCES run_activity_days(day), activity_id TEXT NOT NULL REFERENCES run_activity(id),
      observations INTEGER NOT NULL, input_tokens INTEGER NOT NULL, input_known INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, output_known INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL, cache_read_known INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL, cache_write_known INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL, total_known INTEGER NOT NULL,
      amount REAL NOT NULL, amount_known INTEGER NOT NULL,
      PRIMARY KEY (day, activity_id)
    ) STRICT;
    CREATE INDEX run_activity_estimate_daily_stream ON run_activity_estimate_daily(activity_id, day);

    CREATE TABLE run_activity_usage_daily (
      day INTEGER NOT NULL REFERENCES run_activity_days(day), activity_id TEXT NOT NULL REFERENCES run_activity(id),
      currency TEXT CHECK (currency IS NOT ''), observations INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL, input_known INTEGER NOT NULL, output_tokens INTEGER NOT NULL, output_known INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL, cache_read_known INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL, cache_write_known INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL, total_known INTEGER NOT NULL, amount REAL NOT NULL, amount_known INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX run_activity_usage_daily_bucket ON run_activity_usage_daily(day, activity_id, COALESCE(currency, ''));
    CREATE INDEX run_activity_usage_daily_stream ON run_activity_usage_daily(activity_id, day);
  `);
}

function checkAppend(
  db: Database,
  event: ActivityCoordinates,
): Exclude<ActivityAppendResult, { kind: "accepted" }> | null {
  const day = Math.floor(event.at / dayMs) * dayMs;
  if (
    db
      .query(sql`
    UPDATE run_activity_days SET late_refusals = late_refusals + 1 WHERE day = ? AND removed = 1
  `)
      .run(day).changes !== 0
  )
    return { kind: "late", day };
  if (
    event.eventKey !== null &&
    db
      .query(sql`
    SELECT 1 FROM run_activity_events WHERE event_key = ?
    UNION ALL SELECT 1 FROM run_activity_superseded_usage WHERE event_key = ?
    LIMIT 1
  `)
      .get(event.eventKey, event.eventKey) !== null
  )
    return { kind: "repeat" };
  db.query(sql`INSERT INTO run_activity_days(day) VALUES (?) ON CONFLICT(day) DO NOTHING`).run(day);
  return null;
}

function recordAppend(db: Database, event: ActivityCoordinates, added: number): void {
  db.query(sql`
    UPDATE run_activity
    SET started_at = MIN(started_at, ?),
      last_observed_at = MAX(COALESCE(last_observed_at, ?), ?), event_count = event_count + ?
    WHERE id = ?
  `).run(event.at, event.receivedAt, event.receivedAt, added, event.activityId);
}

function sameEventBucket(left: string, right: string): string {
  return sql`${left}.activity_id = ${right}.activity_id AND ${left}.kind = ${right}.kind
    AND ${left}.model IS ${right}.model AND ${left}.tool IS ${right}.tool
    AND ${left}.role IS ${right}.role AND ${left}.outcome IS ${right}.outcome`;
}

function adjustEventText(
  db: Database,
  sequence: number,
  delta: {
    tokens: number;
    counted: number;
    gaps: number;
    redacted: number;
  },
): void {
  const { changes } = db
    .query(sql`
    UPDATE run_activity_event_daily AS totals
    SET excerpt_tokens = totals.excerpt_tokens + ?, excerpt_counted = totals.excerpt_counted + ?,
      gaps = gaps + ?, redacted = redacted + ?
    FROM run_activity_events AS event
    WHERE event.sequence = ? AND totals.day = event.day AND ${sameEventBucket("totals", "event")}
  `)
    .run(delta.tokens, delta.counted, delta.gaps, delta.redacted, sequence);
  if (changes !== 1) throw new Error(`Activity event ${sequence} has no daily total`);
}

function countEvents(db: Database, where: string, bindings: Binding[]): void {
  db.query(sql`
    INSERT INTO run_activity_event_daily(
      day, activity_id, kind, model, tool, role, outcome, events,
      offered_bytes, offered_known, captured_bytes, excerpt_tokens, excerpt_counted,
      duration_ms, duration_known, clipped, gaps, redacted
    )
    SELECT day, activity_id, kind, model, tool, role, outcome, COUNT(*),
      COALESCE(SUM(offered_bytes), 0), COUNT(offered_bytes), SUM(captured_bytes),
      COALESCE(SUM(excerpt_tokens), 0), COUNT(excerpt_tokens),
      COALESCE(SUM(duration_ms), 0), COUNT(duration_ms),
      SUM(truncated = 1 OR cap_truncated = 1 OR source_truncated IS 1),
      SUM(text_state = 'gap'), SUM(text_state = 'redacted')
    FROM run_activity_events WHERE ${where}
    GROUP BY day, activity_id, kind, model, tool, role, outcome
    ON CONFLICT DO UPDATE SET
      events = events + excluded.events, offered_bytes = offered_bytes + excluded.offered_bytes,
      offered_known = offered_known + excluded.offered_known, captured_bytes = captured_bytes + excluded.captured_bytes,
      excerpt_tokens = excerpt_tokens + excluded.excerpt_tokens, excerpt_counted = excerpt_counted + excluded.excerpt_counted,
      duration_ms = duration_ms + excluded.duration_ms, duration_known = duration_known + excluded.duration_known,
      clipped = clipped + excluded.clipped, gaps = gaps + excluded.gaps, redacted = redacted + excluded.redacted
  `).run(...bindings);
}

function countReportedUsage(db: Database, where: string, bindings: Binding[], sign: 1 | -1): void {
  db.query(sql`
    WITH measures AS (
      SELECT day, activity_id, json_extract(usage, '$.cost.currency') AS currency,
        json_extract(usage, '$.inputTokens') AS input,
        json_extract(usage, '$.outputTokens') AS output,
        json_extract(usage, '$.cacheReadTokens') AS cache_read,
        json_extract(usage, '$.cacheWriteTokens') AS cache_write,
        json_extract(usage, '$.totalTokens') AS total,
        json_extract(usage, '$.cost.amount') AS spend
      FROM run_activity_events WHERE ${where}
    )
    INSERT INTO run_activity_usage_daily(
      day, activity_id, currency, observations, input_tokens, input_known, output_tokens, output_known,
      cache_read_tokens, cache_read_known, cache_write_tokens, cache_write_known, total_tokens, total_known,
      amount, amount_known
    )
    SELECT day, activity_id, currency, ${sign} * COUNT(*),
      ${sign} * COALESCE(SUM(input), 0), ${sign} * COUNT(input),
      ${sign} * COALESCE(SUM(output), 0), ${sign} * COUNT(output),
      ${sign} * COALESCE(SUM(cache_read), 0), ${sign} * COUNT(cache_read),
      ${sign} * COALESCE(SUM(cache_write), 0), ${sign} * COUNT(cache_write),
      ${sign} * COALESCE(SUM(total), 0), ${sign} * COUNT(total),
      ${sign} * COALESCE(SUM(spend), 0), ${sign} * COUNT(spend)
    FROM measures WHERE true GROUP BY day, activity_id, currency
    ON CONFLICT DO UPDATE SET
      observations = observations + excluded.observations,
      input_tokens = input_tokens + excluded.input_tokens, input_known = input_known + excluded.input_known,
      output_tokens = output_tokens + excluded.output_tokens, output_known = output_known + excluded.output_known,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_read_known = cache_read_known + excluded.cache_read_known,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, cache_write_known = cache_write_known + excluded.cache_write_known,
      total_tokens = total_tokens + excluded.total_tokens, total_known = total_known + excluded.total_known,
      amount = CASE WHEN amount_known + excluded.amount_known = 0 THEN 0 ELSE amount + excluded.amount END,
      amount_known = amount_known + excluded.amount_known
  `).run(...bindings);
  if (sign === -1)
    db.query(sql`
    DELETE FROM run_activity_usage_daily WHERE activity_id = ? AND observations = 0
  `).run(...bindings);
}

function countEstimates(db: Database, where: string, bindings: Binding[]): void {
  db.query(sql`
    INSERT INTO run_activity_estimate_daily(day, activity_id, observations,
      input_tokens, input_known, output_tokens, output_known, cache_read_tokens, cache_read_known,
      cache_write_tokens, cache_write_known, total_tokens, total_known, amount, amount_known)
    SELECT ${utcDay("at")} AS day, activity_id, COUNT(*),
      COALESCE(SUM(input_tokens), 0), COUNT(input_tokens),
      COALESCE(SUM(output_tokens), 0), COUNT(output_tokens),
      COALESCE(SUM(cache_read_tokens), 0), COUNT(cache_read_tokens),
      COALESCE(SUM(cache_write_tokens), 0), COUNT(cache_write_tokens),
      COALESCE(SUM(total_tokens), 0), COUNT(total_tokens), COALESCE(SUM(usd), 0), COUNT(usd)
    FROM run_activity_estimates WHERE ${where} GROUP BY day, activity_id
    ON CONFLICT DO UPDATE SET
      observations = observations + excluded.observations,
      input_tokens = input_tokens + excluded.input_tokens, input_known = input_known + excluded.input_known,
      output_tokens = output_tokens + excluded.output_tokens, output_known = output_known + excluded.output_known,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_read_known = cache_read_known + excluded.cache_read_known,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, cache_write_known = cache_write_known + excluded.cache_write_known,
      total_tokens = total_tokens + excluded.total_tokens, total_known = total_known + excluded.total_known,
      amount = amount + excluded.amount, amount_known = amount_known + excluded.amount_known
  `).run(...bindings);
}

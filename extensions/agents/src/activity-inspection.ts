import type { Database } from "bun:sqlite";

import { Fault, sql, type Clock } from "@botlake/core";
import { runUsageSchema } from "@botlake/native-session";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ActivityTextStore, TextRef } from "./activity-text/index.ts";
import { runActivityStreamSchema, type RunActivityOptions } from "./node-model.ts";

const streamColumns = sql`
  id, run_id AS run, invocation, identity, provider, session_id AS sessionId,
  session_path AS sessionPath, capabilities, started_at AS startedAt,
  last_observed_at AS lastObservedAt, ended_at AS endedAt,
  expires_at AS expiresAt, expired_at AS expiredAt, event_count AS eventCount,
  seat, repo, tasks, audience
`;
const eventColumns = sql`
  sequence, activity_id AS activity, at, kind, turn_id AS turnId, call_id AS callId,
  tool, role, outcome, truncated, usage, model, duration_ms AS durationMs,
  text_state AS state, text_reason AS reason, text_binding AS binding,
  offered_bytes AS offeredBytes, captured_bytes AS capturedBytes,
  cap_truncated AS capTruncated, excerpt_tokens AS excerptTokens,
  source_truncated AS sourceTruncated
`;
const rowSchema = Schema.Struct({
  sequence: Schema.Int,
  activity: Schema.String,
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
  turnId: Schema.NullOr(Schema.String),
  callId: Schema.NullOr(Schema.String),
  tool: Schema.NullOr(Schema.String),
  role: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.String),
  truncated: Schema.Int,
  usage: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Int),
  state: Schema.Literals(["none", "empty", "pending", "stored", "gap", "redacted"]),
  reason: Schema.NullOr(Schema.String),
  binding: Schema.NullOr(Schema.String),
  offeredBytes: Schema.NullOr(Schema.Int),
  capturedBytes: Schema.Int,
  capTruncated: Schema.Int,
  excerptTokens: Schema.NullOr(Schema.Int),
  sourceTruncated: Schema.NullOr(Schema.Int),
});
const decodeRow = Schema.decodeUnknownSync(rowSchema);
const decodeRows = Schema.decodeUnknownSync(Schema.Array(rowSchema));
type Row = typeof rowSchema.Type;
export type ActivityListPage = Effect.Success<ReturnType<ActivityInspection["list"]>>;
export type ActivityCost = { amount: number; currency: "USD"; partial: boolean } | null;
type Stream = ReturnType<typeof runActivityStreamSchema.parse>;
export type Field = "input" | "output" | "error" | "message";
type ReadState = Row["state"] | "missing" | "unavailable" | "expired";
interface ScopeFilters {
  id?: string | undefined;
  run?: string | undefined;
  task?: string | undefined;
  since?: number | undefined;
  until?: number | undefined;
  field?: Field | undefined;
}
interface PageRequest extends ScopeFilters {
  after: number;
  limit: number;
}
interface ShowRequest {
  event: number;
  around: number;
  offset: number;
  maxBytes?: number | undefined;
}
interface SearchOmission {
  reason: string;
  count: number;
  day?: string;
}

/** Selects rows independently of text; re-checks the ledger after every worker await before serving. */
export class ActivityInspection {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly options: RunActivityOptions,
    private readonly store: ActivityTextStore,
    private readonly cutoff: () => number,
    private readonly removed: (sequence: number) => boolean,
  ) {}

  header(id: string): Stream {
    return runActivityStreamSchema.parse(
      this.db.query(sql`SELECT ${streamColumns} FROM run_activity WHERE id = ?`).get(id),
    );
  }

  resolve(id: string): Stream {
    const row = this.db
      .query(sql`
      SELECT ${streamColumns} FROM run_activity
      WHERE id = ? OR run_id = ? OR identity = ?
      ORDER BY (id = ?) DESC, rowid DESC LIMIT 1
    `)
      .get(id, id, id, id);
    if (row === null)
      throw new Fault("activity", "No run activity for this handle, run or identity");
    return runActivityStreamSchema.parse(row);
  }

  list(input: PageRequest, cost: (stream: string) => ActivityCost) {
    return Effect.gen({ self: this }, function* () {
      const selection = this.select(input, input.limit + 1);
      const page = selection.rows.slice(0, input.limit);
      const views = yield* this.readMany(page);
      return {
        stream: selection.stream,
        ...(selection.stream === null ? {} : { estimatedCost: cost(selection.stream.id) }),
        events: views,
        nextCursor: selection.rows.length > input.limit ? (page.at(-1)?.sequence ?? null) : null,
      };
    });
  }

  show(input: ShowRequest) {
    return Effect.gen({ self: this }, function* () {
      const row = this.row(input.event);
      if (row === null)
        return { status: this.removed(input.event) ? "no-longer-retained" : "unknown" } as const;
      const stream = this.header(row.activity);
      const pair =
        row.callId === null || !["tool-started", "tool-ended"].includes(row.kind)
          ? null
          : this.findPair(row);
      const previous = input.around === 0 ? [] : this.neighbors(row, input.around, "before");
      const next = input.around === 0 ? [] : this.neighbors(row, input.around, "after");
      const ref = reference(row);
      const chunk =
        input.maxBytes === undefined ||
        row.state !== "stored" ||
        row.at <= this.cutoff() ||
        ref === null
          ? null
          : yield* this.store.chunk(ref, input.offset, input.maxBytes).pipe(
              Effect.timeoutOrElse({
                duration: this.options.readWaitMs,
                orElse: () => Effect.succeed({ state: "unavailable" as const }),
              }),
            );
      const views = yield* this.readMany([
        row,
        ...(pair === null ? [] : [pair]),
        ...previous,
        ...next,
      ]);
      const [selected, ...related] = views;
      if (selected === undefined)
        return yield* Effect.die(new Error("Selected Activity row lost during hydration"));
      const same = this.row(input.event);
      if (same === null)
        return { status: this.removed(input.event) ? "no-longer-retained" : "unknown" } as const;
      if (selected.text.state === "stored" && chunk?.state === "invalid-offset")
        return yield* new Fault("activity-offset", chunk.reason);
      const body =
        selected.text.state === "stored" && chunk?.state === "stored" ? chunk.body : null;
      return {
        status: "found" as const,
        stream,
        event:
          selected.text.state === "stored" &&
          (chunk?.state === "missing" || chunk?.state === "unavailable")
            ? { ...selected, summary: "", text: { ...selected.text, state: chunk.state } }
            : selected,
        paired: pair === null ? null : (related[0] ?? null),
        neighbors: related.slice(pair === null ? 0 : 1),
        body,
      };
    });
  }

  search(input: PageRequest & { query: string }) {
    return Effect.gen({ self: this }, function* () {
      const slice = this.select(input, 257);
      const candidates = slice.rows.slice(0, 256);
      const cutoff = this.cutoff();
      const refs = candidates.flatMap((row) => {
        const ref = reference(row);
        return row.at > cutoff && row.state === "stored" && ref !== null ? [ref] : [];
      });
      const result =
        refs.length === 0
          ? { scanned: 0, matches: [], missing: [], unavailable: [] }
          : yield* this.store.search(refs, input.query, this.options.searchSliceBytes).pipe(
              Effect.timeoutOrElse({
                duration: this.options.readWaitMs,
                orElse: () =>
                  Effect.succeed({
                    scanned: refs.length,
                    matches: [],
                    missing: [],
                    unavailable: refs.map((ref) => ref.sequence),
                  }),
              }),
            );
      const visited = refs[result.scanned]?.sequence ?? Infinity;
      const hits = new Set(result.matches);
      const missing = new Set(result.missing);
      const unavailable = new Set(result.unavailable);
      const shortlist = candidates
        .filter((row) => row.sequence < visited && hits.has(row.sequence))
        .slice(0, input.limit + 1);
      const views = yield* this.readMany(shortlist.slice(0, input.limit));
      const finalCutoff = this.cutoff();
      const omissions = new Map<string, SearchOmission>();
      const flag = (reason: string, day?: string) => {
        const key = JSON.stringify([reason, day]);
        const entry = omissions.get(key);
        omissions.set(key, {
          reason,
          ...(day === undefined ? {} : { day }),
          count: 1 + (entry?.count ?? 0),
        });
      };
      const stop = shortlist[input.limit]?.sequence ?? visited;
      let last: number | null = null;
      for (const row of candidates) {
        if (row.sequence >= stop) break;
        last = row.sequence;
        const current = this.row(row.sequence);
        if (current === null || current.at <= finalCutoff) flag("expired");
        else if (["gap", "pending", "redacted"].includes(current.state)) flag(current.state);
        else if (row.state === "pending") flag("pending");
        else if (missing.has(row.sequence)) flag("missing", utcDay(row.at));
        else if (unavailable.has(row.sequence)) flag("unavailable", utcDay(row.at));
      }
      for (const event of views) {
        if (event.text.state === "missing" || event.text.state === "unavailable")
          flag(event.text.state, utcDay(event.at));
      }
      const more = stop !== Infinity || slice.rows.length > candidates.length;
      if (more) flag("budget-reached");
      return {
        stream: slice.stream,
        events: views.filter((event) => event.text.state === "stored"),
        complete: omissions.size === 0,
        omissions: [...omissions.values()],
        nextCursor: more ? last : null,
      };
    });
  }

  peek(
    input: {
      id: string;
      limit: number;
      showStream?: boolean | undefined;
      showEvents?: boolean | undefined;
    },
    cost: (stream: string) => ActivityCost,
  ) {
    return Effect.gen({ self: this }, function* () {
      const stream = this.resolve(input.id);
      const recent = decodeRows(
        this.db
          .query(sql`
        SELECT ${eventColumns} FROM run_activity_events WHERE activity_id = ?
        ORDER BY sequence DESC LIMIT ?
      `)
          .all(stream.id, input.limit + 1),
      )
        .slice(0, input.limit)
        .toReversed();
      const outstanding = decodeRows(
        this.db
          .query(sql`
        SELECT ${eventColumns} FROM run_activity_events AS started
        WHERE activity_id = ? AND kind = 'tool-started'
          AND NOT EXISTS (SELECT 1 FROM run_activity_events AS ended
            WHERE ended.activity_id = started.activity_id AND ended.kind = 'tool-ended'
              AND ended.call_id = started.call_id)
          AND NOT EXISTS (SELECT 1 FROM run_activity_events AS boundary
            WHERE boundary.activity_id = started.activity_id
              AND boundary.kind IN ('turn-ended', 'session-ended')
              AND boundary.sequence > started.sequence)
        ORDER BY sequence DESC LIMIT ?
      `)
          .all(stream.id, input.limit + 1),
      );
      const usage = this.db
        .query(sql`
        SELECT ${eventColumns} FROM run_activity_events
        WHERE activity_id = ? AND kind = 'usage' ORDER BY sequence DESC LIMIT 1
      `)
        .get(stream.id);
      const views = yield* this.readMany([...recent, ...outstanding.slice(0, input.limit)]);
      const render = (event: (typeof views)[number]) =>
        input.showEvents === true
          ? event
          : {
              kind: event.kind,
              tool: event.tool,
              summary: event.summary.slice(0, 160),
              outcome: event.outcome,
              truncated: event.truncated || event.summary.length > 160,
              text: { state: event.text.state, reason: event.text.reason },
            };
      return {
        stream:
          input.showStream === true
            ? stream
            : { id: stream.id, eventCount: stream.eventCount, expiredAt: stream.expiredAt },
        recent: views.slice(0, recent.length).map((view) => render(view)),
        outstandingTools: views.slice(recent.length).map((view) => render(view)),
        moreRecent: stream.expiredAt === null && stream.eventCount > recent.length,
        moreOutstandingTools: outstanding.length > input.limit,
        latestUsage:
          usage === null || decodeRow(usage).at <= this.cutoff()
            ? null
            : usageValue(decodeRow(usage).usage),
        estimatedCost: cost(stream.id),
        observedAgoMs:
          stream.lastObservedAt === null ? null : this.clock.now() - stream.lastObservedAt,
      };
    });
  }

  private row(sequence: number): Row | null {
    const raw = this.db
      .query(sql`SELECT ${eventColumns} FROM run_activity_events WHERE sequence = ?`)
      .get(sequence);
    return raw === null ? null : decodeRow(raw);
  }

  private select(input: PageRequest, limit: number) {
    const byId = input.id === undefined ? null : this.resolve(input.id);
    const filter = ["sequence > ?"];
    const params: (number | string)[] = [input.after];
    const where = (clause: string, value: string | number) => {
      filter.push(clause);
      params.push(value);
    };
    if (byId !== null) where("activity_id = ?", byId.id);
    if (input.run !== undefined)
      where("activity_id IN (SELECT id FROM run_activity WHERE run_id = ?)", input.run);
    if (input.task !== undefined)
      where(
        sql`
      activity_id IN (SELECT run_activity.id FROM run_activity, json_each(tasks) WHERE value = ?)
    `,
        input.task,
      );
    if (input.field !== undefined)
      where(
        sql`
      (CASE kind WHEN 'tool-started' THEN 'input' WHEN 'message' THEN 'message'
       WHEN 'tool-ended' THEN CASE outcome WHEN 'completed' THEN 'output' ELSE 'error' END END) = ?
    `,
        input.field,
      );
    const fullScope =
      input.id !== undefined ||
      input.run !== undefined ||
      input.task !== undefined ||
      input.until !== undefined;
    const since =
      input.since ?? (fullScope ? undefined : this.clock.now() - this.options.routineMs);
    if (since !== undefined) where("at >= ?", since);
    if (input.until !== undefined) where("at < ?", input.until);
    const rows = decodeRows(
      this.db
        .query(sql`
      SELECT ${eventColumns} FROM run_activity_events WHERE ${filter.join(" AND ")}
      ORDER BY sequence LIMIT ?
    `)
        .all(...params, limit),
    );
    return { stream: byId, rows };
  }

  private findPair(row: Row): Row | null {
    const raw = this.db
      .query(sql`
      SELECT ${eventColumns} FROM run_activity_events
      WHERE activity_id = ? AND call_id = ? AND kind = ? ORDER BY abs(sequence - ?) LIMIT 1
    `)
      .get(
        row.activity,
        row.callId,
        row.kind === "tool-started" ? "tool-ended" : "tool-started",
        row.sequence,
      );
    return raw === null ? null : decodeRow(raw);
  }

  private neighbors(row: Row, count: number, direction: "before" | "after") {
    const previous = direction === "before";
    const rows = decodeRows(
      this.db
        .query(sql`
      SELECT ${eventColumns} FROM run_activity_events
      WHERE activity_id = ? AND sequence ${previous ? "<" : ">"} ?
      ORDER BY sequence ${previous ? "DESC" : "ASC"} LIMIT ?
    `)
        .all(row.activity, row.sequence, count),
    );
    return previous ? rows.toReversed() : rows;
  }

  private readMany(rows: readonly Row[]) {
    return Effect.gen({ self: this }, function* () {
      const cutoff = this.cutoff();
      const seen = new Map<
        number,
        { state: "stored"; summary: string } | { state: "missing" | "unavailable" }
      >();
      yield* Effect.forEach(
        new Map(rows.map((row) => [row.sequence, row])).values(),
        (row) => {
          const ref = reference(row);
          if (row.at <= cutoff || row.state !== "stored" || ref === null) return Effect.void;
          return this.store.preview(ref, eventField(row) === "error" ? "tail" : "head").pipe(
            Effect.tap((read) =>
              Effect.sync(() => {
                seen.set(row.sequence, read);
              }),
            ),
          );
        },
        { concurrency: 8, discard: true },
      ).pipe(
        Effect.timeoutOrElse({ duration: this.options.readWaitMs, orElse: () => Effect.void }),
      );
      const nowCutoff = this.cutoff();
      const streams = new Map<string, Stream>();
      return rows.map((row) => {
        const current = this.row(row.sequence);
        const read = seen.get(row.sequence);
        const state: ReadState =
          current?.state === "redacted"
            ? "redacted"
            : current === null || row.at <= nowCutoff
              ? "expired"
              : row.state !== "stored"
                ? row.state
                : current.binding !== row.binding
                  ? "missing"
                  : (read?.state ?? "unavailable");
        const summary = state === "stored" && read?.state === "stored" ? read.summary : "";
        const stream = streams.get(row.activity) ?? this.header(row.activity);
        streams.set(row.activity, stream);
        return projectEvent(current ?? row, state, summary, stream);
      });
    });
  }
}

export function utcDay(at: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(at)).slice(0, 10);
}

function eventField(row: Pick<Row, "kind" | "outcome">): Field | null {
  switch (row.kind) {
    case "message":
      return "message";
    case "tool-started":
      return "input";
    case "tool-ended":
      return row.outcome === "completed" ? "output" : "error";
    case "session-started":
    case "session-ended":
    case "turn-started":
    case "turn-ended":
    case "usage":
      return null;
  }
}

function projectEvent(
  row: Row,
  state: ReadState,
  summary: string,
  { run, provider, identity, audience, sessionPath }: Stream,
) {
  const {
    binding: _binding,
    state: _state,
    reason,
    offeredBytes,
    capturedBytes,
    capTruncated,
    sourceTruncated,
    truncated,
    usage,
    ...metadata
  } = row;
  const field = eventField(row);
  return {
    ...metadata,
    usage: state === "expired" ? null : usageValue(usage),
    summary,
    source: { run, provider, identity, audience, sessionPath },
    truncated: truncated !== 0,
    sourceTruncated: sourceTruncated === null ? null : sourceTruncated !== 0,
    text: {
      state,
      reason: state === "gap" ? reason : null,
      field,
      offeredBytes,
      capturedBytes,
      capTruncated: capTruncated !== 0,
    },
  };
}

function usageValue(raw: string | null) {
  return raw === null ? null : runUsageSchema.parse(JSON.parse(raw));
}

function reference(row: Row): TextRef | null {
  return row.binding === null
    ? null
    : { sequence: row.sequence, day: utcDay(row.at), binding: row.binding };
}

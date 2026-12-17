import { Fault, q, sql, type Context, type Node } from "@botlake/core";
import {
  isUnretainedExternalParticipant,
  retireExternalIdentity,
} from "@botlake/extension-identity";
import {
  agentMetadataSchema,
  providerSchema,
  runUsageSchema,
  type NativeRegistration,
  type RunActivityDetail,
  type RunUsage,
} from "@botlake/native-session";
import { z } from "zod";

import {
  hasTokens,
  rateDate,
  sameTokenCounts,
  standardUsd,
  type TokenCounts,
  tokenRegression,
  tokensSince,
} from "./codex-estimates.ts";
import {
  agentAttributes,
  runActivityAttributes,
  runActivityRelations,
  runActivityStreamSchema,
  runActivityEventSchema,
} from "./node-model.ts";

const externalRunKeys = new Set<string>([
  agentAttributes.run,
  agentAttributes.external,
  agentAttributes.provider,
  agentAttributes.sessionId,
  agentAttributes.cwd,
  agentAttributes.state,
  agentAttributes.identity,
  agentAttributes.audience,
  agentAttributes.sessionConfirmed,
  agentAttributes.integration,
  agentAttributes.observation,
  agentAttributes.activity,
]);
const headers = z.compile(z.array(runActivityStreamSchema));
const events = z.compile(z.array(runActivityEventSchema));
const usageJson = z.string().transform((value) => runUsageSchema.parse(JSON.parse(value)));
const totals = z.compile(z.object({ usage: usageJson }));
const historicalDelta = z.compile(z.object({ at: z.number().int(), usage: usageJson }));
const observedModel = z.compile(z.object({ model: agentMetadataSchema.shape.model }).nullish());
const estimateAggregate = z.compile(
  z.object({ amount: z.number().nullable(), missing: z.number() }),
);
const wakeSchema = z.compile(z.object({ id: z.string() }));
const boundaries = {
  "session-start": "session-started",
  "session-end": "session-ended",
  "agent-start": "turn-started",
  "agent-end": "turn-ended",
  metadata: null,
} as const;
/** Harnesses whose session figures cover every earlier invocation of the same native session. */
const cumulativeProviders = new Set(["claude", "codex"]);
const headerColumns = sql`
  id, run_id AS run, invocation, identity, provider, session_id AS sessionId,
  session_path AS sessionPath, capabilities, started_at AS startedAt,
  last_observed_at AS lastObservedAt, ended_at AS endedAt,
  expires_at AS expiresAt, expired_at AS expiredAt, event_count AS eventCount
`;
const eventColumns = sql`
  sequence, activity_id AS activity, at, kind, turn_id AS turnId,
  call_id AS callId, tool, role, summary, outcome, truncated, usage
`;

const text = z.string().min(1);
const limit = z.number().int().min(1).max(100);
const pagination = { after: z.number().int().nonnegative().default(0), limit: limit.default(20) };

/** Distinct reads keep paging, phrase search and targeted inspection independent. */
export const activityReadSchema = z.compile(
  z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("list"), id: text.optional(), ...pagination }),
    z.strictObject({
      operation: z.literal("search"),
      id: text.optional(),
      query: text,
      ...pagination,
    }),
    z.strictObject({
      operation: z.literal("peek"),
      id: text,
      limit: limit.default(5),
      showEvents: z.boolean().optional(),
      showStream: z.boolean().optional(),
    }),
  ]),
);

export type ActivityRead = z.infer<typeof activityReadSchema>;

type Stream = z.infer<typeof runActivityStreamSchema>;
type Boundary = NonNullable<(typeof boundaries)[keyof typeof boundaries]>;
interface CodexBoundary {
  turnId: string | null;
  model: string | null;
}
type Entry =
  | RunActivityDetail
  | { kind: Boundary; turnId: string | null; summary: string; truncated: boolean };

/** SQL owns log volume; one graph handle survives each stream's eventual expiry. */
export class RunActivity {
  constructor(
    private readonly ctx: Context,
    private readonly authority: symbol,
    private readonly retentionMs: number,
  ) {
    ctx.graph.db.run(sql`
      CREATE TABLE IF NOT EXISTS run_activity (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, invocation TEXT, identity TEXT,
        provider TEXT NOT NULL, session_id TEXT, session_path TEXT,
        capabilities TEXT NOT NULL DEFAULT '[]', started_at INTEGER NOT NULL,
        last_observed_at INTEGER, ended_at INTEGER, expires_at INTEGER,
        expired_at INTEGER, event_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS run_activity_runs ON run_activity(run_id);
      CREATE INDEX IF NOT EXISTS run_activity_identities ON run_activity(identity);
      CREATE INDEX IF NOT EXISTS run_activity_sessions ON run_activity(session_id);
      CREATE INDEX IF NOT EXISTS run_activity_expiry ON run_activity(expires_at)
        WHERE expired_at IS NULL;
      -- Unadjusted harness totals. They outlive event expiry: a later resume subtracts them.
      CREATE TABLE IF NOT EXISTS run_activity_totals (
        activity_id TEXT PRIMARY KEY REFERENCES run_activity(id), usage TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_activity_estimates (
        activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
        turn_id TEXT, model TEXT, input_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
        usd REAL, rate_date TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_activity_estimates_stream_turn
        ON run_activity_estimates(activity_id, turn_id);
      CREATE INDEX IF NOT EXISTS run_activity_estimates_time ON run_activity_estimates(at);
      CREATE TABLE IF NOT EXISTS run_activity_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        activity_id TEXT NOT NULL REFERENCES run_activity(id), at INTEGER NOT NULL,
        kind TEXT NOT NULL, turn_id TEXT, call_id TEXT, tool TEXT, role TEXT,
        summary TEXT NOT NULL, outcome TEXT, truncated INTEGER NOT NULL, usage TEXT
      );
      CREATE INDEX IF NOT EXISTS run_activity_page ON run_activity_events(activity_id, sequence);
      CREATE INDEX IF NOT EXISTS run_activity_calls ON run_activity_events(activity_id, call_id, kind);
      CREATE VIRTUAL TABLE IF NOT EXISTS run_activity_search USING fts5(
        summary, content='run_activity_events', content_rowid='sequence'
      );
      CREATE TRIGGER IF NOT EXISTS run_activity_search_insert AFTER INSERT ON run_activity_events BEGIN
        INSERT INTO run_activity_search(rowid, summary) VALUES (new.sequence, new.summary);
      END;
      CREATE TRIGGER IF NOT EXISTS run_activity_search_delete AFTER DELETE ON run_activity_events BEGIN
        INSERT INTO run_activity_search(run_activity_search, rowid, summary)
          VALUES ('delete', old.sequence, old.summary);
      END;
    `);
    ctx.scheduler.register("agents/activity-expire", (wake) => {
      const { id } = wakeSchema.parse(wake.payload);
      this.expire(id);
    });
    ctx.graph.protect((changes, token) => {
      if (token === authority) return;
      for (const change of changes) {
        if (
          change.kind === "node" &&
          (change.before?.attributes[runActivityAttributes.stream] === true ||
            change.after?.attributes[runActivityAttributes.stream] === true)
        )
          throw new Fault("activity", "Run activity handles require Agents");
        if (
          change.kind === "edge" &&
          Object.values(runActivityRelations).some(
            (relation) => relation === (change.after ?? change.before)?.relation,
          )
        )
          throw new Fault("activity", "Run activity links require Agents");
      }
    });
  }

  create(run: Node, invocation: string | null): string {
    return this.ctx.graph.atomic(() => {
      const handle = this.ctx.graph.add({
        title: `Run activity ${run.id}`,
        state: "closed",
        attributes: { [runActivityAttributes.stream]: true },
      });
      this.ctx.graph.db
        .query(sql`
        INSERT INTO run_activity(id, run_id, invocation, provider, started_at)
        VALUES (?, ?, ?, ?, ?)
      `)
        .run(
          handle.id,
          run.id,
          invocation,
          providerSchema.parse(run.attributes[agentAttributes.provider]),
          this.ctx.clock.now(),
        );
      this.ctx.graph.connect(handle.id, run.id, runActivityRelations.run);
      this.ctx.graph.setAttributes(run.id, { [agentAttributes.activity]: handle.id });
      return handle.id;
    }, this.authority);
  }

  observe(
    run: Node,
    input: NativeRegistration,
    identity: { identity: string; nodeId: string },
  ): "retained" | "discarded" {
    return this.ctx.graph.atomic(() => {
      const reference = run.attributes[agentAttributes.activity];
      let stream = typeof reference === "string" ? this.header(reference) : null;
      if (
        stream === null ||
        (input.event === "session-start" &&
          stream.endedAt !== null &&
          run.attributes[agentAttributes.external] === true)
      )
        stream = this.header(this.create(run, input.invocation ?? null));
      if (stream.expiredAt !== null) return "retained";
      this.ctx.graph.db
        .query(sql`
        UPDATE run_activity SET identity = ?, session_id = ?,
          session_path = COALESCE(?, session_path), capabilities = COALESCE(?, capabilities)
        WHERE id = ?
      `)
        .run(
          identity.identity,
          input.nativeSessionId,
          input.sessionPath ?? null,
          input.capabilities === undefined ? null : JSON.stringify(input.capabilities),
          stream.id,
        );

      const kind = boundaries[input.event];
      const boundary =
        kind === null
          ? []
          : [{ kind, turnId: input.turnId ?? null, summary: "", truncated: false }];
      const details = input.activity ?? [];
      const rows =
        input.event === "agent-end" || input.event === "session-end"
          ? [...details, ...boundary]
          : [...boundary, ...details];
      const codexBoundary =
        stream.provider === "codex" &&
        run.attributes[agentAttributes.external] === true &&
        (input.event === "agent-end" || input.event === "session-end")
          ? {
              turnId: input.turnId ?? null,
              model:
                input.model === undefined
                  ? (observedModel.parse(run.attributes[agentAttributes.observation])?.model ??
                    null)
                  : input.model,
            }
          : null;
      this.append(stream, rows, codexBoundary);
      if (input.event === "session-end" && run.attributes[agentAttributes.external] === true) {
        if (this.isIsolatedEmptySession(run, stream, identity)) {
          const { graph } = this.ctx;
          graph.db.query(sql`DELETE FROM run_activity_events WHERE activity_id = ?`).run(stream.id);
          graph.db.query(sql`DELETE FROM run_activity WHERE id = ?`).run(stream.id);
          graph.burn([stream.id], { snapshot: false });
          retireExternalIdentity(this.ctx, identity.nodeId, run.id);
          graph.burn([run.id], { snapshot: false });
          return "discarded";
        }
        this.end(stream.id);
      }
      if (this.ctx.graph.edge(stream.id, identity.nodeId, runActivityRelations.identity) === null)
        this.ctx.graph.connect(stream.id, identity.nodeId, runActivityRelations.identity);
      return "retained";
    }, this.authority);
  }

  /** Usage a managed process reported in its output, recorded before its stream settles. */
  recordUsage(run: Node, usage: RunUsage): void {
    const reference = run.attributes[agentAttributes.activity];
    if (typeof reference !== "string") return;
    this.ctx.graph.atomic(() => {
      this.append(this.header(reference), [{ kind: "usage", turnId: null, usage }]);
    }, this.authority);
  }

  settle(run: Node): void {
    const reference = run.attributes[agentAttributes.activity];
    if (typeof reference === "string") this.end(reference);
  }

  read(input: ActivityRead) {
    if (input.operation === "peek") return this.peek(this.resolve(input.id), input);
    const stream = input.id === undefined ? null : this.resolve(input.id);
    const search =
      input.operation === "search"
        ? sql`
      AND sequence IN (SELECT rowid FROM run_activity_search WHERE run_activity_search MATCH ?)
    `
        : "";
    const parameters: (string | number)[] =
      stream === null ? [input.after] : [stream.id, input.after];
    if (input.operation === "search") parameters.push(`"${input.query.replaceAll('"', '""')}"`);
    parameters.push(input.limit + 1);
    const page = events.parse(
      this.ctx.graph.db
        .query(sql`
      SELECT ${eventColumns} FROM run_activity_events
      WHERE ${stream === null ? "1 = 1" : "activity_id = ?"} AND sequence > ? ${search} ORDER BY sequence LIMIT ?
    `)
        .all(...parameters),
    );
    const selected = page.slice(0, input.limit);
    return {
      stream,
      ...(input.operation === "list" && stream !== null
        ? { estimatedCost: this.estimatedCost(stream.id) }
        : {}),
      events: selected,
      nextCursor: page.length > input.limit ? (selected.at(-1)?.sequence ?? null) : null,
    };
  }

  start(): void {
    for (const row of headers.parse(
      this.ctx.graph.db
        .query(sql`
      SELECT ${headerColumns} FROM run_activity WHERE expires_at IS NOT NULL AND expired_at IS NULL
    `)
        .all(),
    )) {
      if (row.expiresAt !== null && row.expiresAt <= this.ctx.clock.now()) this.expire(row.id);
      else if (row.expiresAt !== null) this.schedule(row.id, row.expiresAt);
    }
  }

  // -- Private helpers --

  // The header is from before shutdown; read the events after appending final details.
  private isIsolatedEmptySession(
    run: Node,
    stream: Stream,
    identity: { identity: string; nodeId: string },
  ): boolean {
    if (
      stream.eventCount !== 1 ||
      stream.lastObservedAt === null ||
      stream.endedAt !== null ||
      stream.expiresAt !== null ||
      stream.invocation !== null ||
      stream.run !== run.id ||
      stream.identity !== identity.identity ||
      stream.provider !== run.attributes[agentAttributes.provider] ||
      stream.sessionId !== run.attributes[agentAttributes.sessionId] ||
      run.attributes[agentAttributes.identity] !== identity.identity ||
      run.attributes[agentAttributes.state] !== "external" ||
      run.attributes[agentAttributes.integration] !== "native" ||
      run.attributes[agentAttributes.sessionConfirmed] !== true ||
      run.state !== "active" ||
      run.reference !== null ||
      !Object.keys(run.attributes).every((key) => externalRunKeys.has(key))
    )
      return false;

    const { graph } = this.ctx;
    const empty = graph.db
      .query(sql`
        SELECT 1 FROM run_activity AS current
        WHERE current.id = ? AND current.event_count = 2
          AND (
            SELECT json_group_array(kind ORDER BY sequence)
            FROM run_activity_events WHERE activity_id = current.id
          ) = json_array('session-started', 'session-ended')
          AND NOT EXISTS (
            SELECT 1 FROM run_activity_events
            WHERE activity_id = current.id AND (
              turn_id IS NOT NULL OR call_id IS NOT NULL OR tool IS NOT NULL OR role IS NOT NULL
              OR summary <> '' OR outcome IS NOT NULL OR truncated <> 0 OR usage IS NOT NULL
            )
          )
          AND NOT EXISTS (SELECT 1 FROM run_activity_totals WHERE activity_id = current.id)
          AND NOT EXISTS (
            SELECT 1 FROM run_activity AS other
            WHERE other.id <> current.id AND (
              other.run_id = current.run_id OR other.identity = current.identity
              OR (other.session_id = current.session_id AND other.provider = current.provider)
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM attributes
            WHERE archived = 0 AND key = ? AND value = json_quote(current.identity)
          )
      `)
      .get(stream.id, agentAttributes.starter);
    if (empty === null) return false;

    const handle = graph.show(stream.id);
    const links = graph.edges(stream.id);
    return (
      handle.state === "closed" &&
      handle.reference === null &&
      handle.attributes[runActivityAttributes.stream] === true &&
      Object.keys(handle.attributes).length === 1 &&
      links.length === 2 &&
      links.every(
        (link) => link.from_id === stream.id && Object.keys(link.attributes).length === 0,
      ) &&
      links.some((link) => link.to_id === run.id && link.relation === runActivityRelations.run) &&
      links.some(
        (link) => link.to_id === identity.nodeId && link.relation === runActivityRelations.identity,
      ) &&
      graph.edges(run.id).length === 2 &&
      graph.edges(identity.nodeId).length === 2 &&
      isUnretainedExternalParticipant(graph, identity.nodeId, run.id)
    );
  }

  private append(stream: Stream, entries: Entry[], codex: CodexBoundary | null = null): void {
    if (entries.length === 0) return;
    const at = this.ctx.clock.now();
    const finalTotal =
      codex === null
        ? undefined
        : entries.findLast((entry) => "usage" in entry && entry.usage.scope === "session");
    let added = 0;
    for (const entry of entries) {
      let usage = "usage" in entry ? entry.usage : null;
      if (usage?.scope === "session") {
        if (
          codex !== null &&
          (entry !== finalTotal || !this.observeCodexUsage(stream.id, usage, codex, at))
        )
          continue;
        // A stream holds one session figure, so a later report replaces an earlier one.
        added -= this.ctx.graph.db
          .query(sql`
          DELETE FROM run_activity_events
          WHERE activity_id = ? AND kind = 'usage' AND json_extract(usage, '$.scope') = 'session'
        `)
          .run(stream.id).changes;
        if (cumulativeProviders.has(stream.provider))
          usage = this.invocationUsage(stream.id, usage);
      }
      this.ctx.graph.db
        .query(sql`
        INSERT INTO run_activity_events(activity_id, at, kind, turn_id, call_id, tool, role, summary, outcome, truncated, usage)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          stream.id,
          at,
          entry.kind,
          entry.turnId,
          "callId" in entry ? entry.callId : null,
          "tool" in entry ? entry.tool : null,
          "role" in entry ? entry.role : null,
          "summary" in entry ? entry.summary : "",
          "outcome" in entry ? entry.outcome : null,
          Number("truncated" in entry && entry.truncated),
          usage === null ? null : JSON.stringify(usage),
        );
      added++;
    }
    this.ctx.graph.db
      .query(sql`
      UPDATE run_activity SET last_observed_at = ?, event_count = event_count + ? WHERE id = ?
    `)
      .run(at, added, stream.id);
  }

  /** Keep the harness total, and return what it adds to the session's previous stream. */
  private invocationUsage(id: string, total: RunUsage): RunUsage {
    this.ctx.graph.db
      .query(sql`INSERT OR REPLACE INTO run_activity_totals(activity_id, usage) VALUES (?, ?)`)
      .run(id, JSON.stringify(total));
    const previous = this.previousSessionTotal(id);
    return previous === null ? total : usageSince(total, previous);
  }

  private previousSessionTotal(id: string): RunUsage | null {
    const row = this.ctx.graph.db
      .query(sql`
      SELECT usage FROM run_activity_totals
      JOIN run_activity AS earlier ON earlier.id = activity_id
      JOIN run_activity AS current ON current.id = ?
      WHERE earlier.provider = current.provider AND earlier.session_id = current.session_id
        AND earlier.rowid < current.rowid
      ORDER BY earlier.rowid DESC LIMIT 1
    `)
      .get(id);
    return row === null ? null : totals.parse(row).usage;
  }

  /** Decide against the raw baseline before invocationUsage replaces it. */
  private observeCodexUsage(
    id: string,
    total: RunUsage,
    boundary: CodexBoundary,
    at: number,
  ): boolean {
    const raw = this.ctx.graph.db
      .query(sql`SELECT usage FROM run_activity_totals WHERE activity_id = ?`)
      .get(id);
    const current = raw === null ? null : totals.parse(raw).usage;
    const previous = current ?? this.previousSessionTotal(id);
    const change = previous === null ? total : tokensSince(total, previous);
    const regressed = tokenRegression(change);
    // On resume a lower total marks a reset, unless its turn was already observed.
    if (
      regressed &&
      (current !== null ||
        (boundary.turnId !== null && this.observedEarlierTurn(id, boundary.turnId)))
    )
      return false;
    const delta = regressed ? total : change;
    if (!hasTokens(delta)) {
      // Echoes must not move the existing usage timestamp, including before the first estimate.
      return (
        current === null ||
        !sameTokenCounts(total, current) ||
        total.cost?.amount !== current.cost?.amount ||
        total.cost?.currency !== current.cost?.currency
      );
    }

    if (current !== null) {
      const row = this.ctx.graph.db
        .query(sql`
        SELECT at, usage FROM run_activity_events
        WHERE activity_id = ? AND kind = 'usage' AND json_extract(usage, '$.scope') = 'session'
          AND NOT EXISTS (SELECT 1 FROM run_activity_estimates WHERE activity_id = ?)
      `)
        .get(id, id);
      if (row !== null) {
        const historical = historicalDelta.parse(row);
        if (hasTokens(historical.usage))
          this.insertEstimate(id, historical.at, null, null, historical.usage, null);
      }
    }
    this.insertEstimate(
      id,
      at,
      boundary.turnId,
      boundary.model,
      delta,
      total.cost === null ? standardUsd(delta, boundary.model) : null,
    );
    return true;
  }

  private observedEarlierTurn(id: string, turnId: string): boolean {
    return (
      this.ctx.graph.db
        .query(sql`
      SELECT 1 FROM run_activity AS current
      JOIN run_activity AS stream ON stream.provider = current.provider
        AND stream.session_id = current.session_id AND stream.rowid < current.rowid
      JOIN run_activity_estimates AS estimate ON estimate.activity_id = stream.id
      WHERE current.id = ? AND estimate.turn_id = ? LIMIT 1
    `)
        .get(id, turnId) !== null
    );
  }

  private insertEstimate(
    id: string,
    at: number,
    turnId: string | null,
    model: string | null,
    tokens: TokenCounts,
    usd: number | null,
  ): void {
    this.ctx.graph.db
      .query(sql`
      INSERT INTO run_activity_estimates(activity_id, at, turn_id, model,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens, usd, rate_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        id,
        at,
        turnId,
        model,
        tokens.inputTokens,
        tokens.cacheReadTokens,
        tokens.cacheWriteTokens,
        tokens.outputTokens,
        tokens.totalTokens,
        usd,
        rateDate,
      );
  }

  private estimatedCost(id: string) {
    const { amount, missing } = estimateAggregate.parse(
      this.ctx.graph.db
        .query(sql`
      SELECT SUM(usd) AS amount, COUNT(*) - COUNT(usd) AS missing
      FROM run_activity_estimates WHERE activity_id = ?
    `)
        .get(id),
    );
    return amount === null ? null : { amount, currency: "USD" as const, partial: missing > 0 };
  }

  private resolve(id: string) {
    const run = this.ctx.graph.all({
      where: q.and(q.eq("id", id), q.eq(q.attr(agentAttributes.run), true)),
      includeArchived: true,
    })[0];
    const handle = run === undefined ? id : run.attributes[agentAttributes.activity];
    if (typeof handle !== "string")
      throw new Fault("activity", "Run has no activity for its current invocation");
    const row = this.ctx.graph.db
      .query(sql`
      SELECT ${headerColumns} FROM run_activity
      WHERE id = ? OR identity = ? ORDER BY rowid DESC LIMIT 1
    `)
      .get(handle, id);
    if (row === null)
      throw new Fault("activity", "No run activity for this handle, run or identity");
    return runActivityStreamSchema.parse(row);
  }

  private peek(
    stream: Stream,
    { limit: pageLimit, showEvents, showStream }: Extract<ActivityRead, { operation: "peek" }>,
  ) {
    const recent = events
      .parse(
        this.ctx.graph.db
          .query(sql`
        SELECT ${eventColumns} FROM run_activity_events
        WHERE activity_id = ? ORDER BY sequence DESC LIMIT ?
      `)
          .all(stream.id, pageLimit),
      )
      .toReversed();
    const tools = events.parse(
      this.ctx.graph.db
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
        .all(stream.id, pageLimit + 1),
    );
    const latestUsage =
      events.parse(
        this.ctx.graph.db
          .query(sql`
        SELECT ${eventColumns} FROM run_activity_events
        WHERE activity_id = ? AND kind = 'usage' ORDER BY sequence DESC LIMIT 1
      `)
          .all(stream.id),
      )[0]?.usage ?? null;
    const preview = (event: z.infer<typeof runActivityEventSchema>) => ({
      kind: event.kind,
      tool: event.tool,
      summary: event.summary.slice(0, 160),
      outcome: event.outcome,
      truncated: event.truncated || event.summary.length > 160,
    });
    const outstandingTools = tools.slice(0, pageLimit);
    return {
      stream:
        showStream === true
          ? stream
          : { id: stream.id, eventCount: stream.eventCount, expiredAt: stream.expiredAt },
      latestUsage,
      estimatedCost: this.estimatedCost(stream.id),
      moreRecent: stream.expiredAt === null && stream.eventCount > recent.length,
      moreOutstandingTools: tools.length > pageLimit,
      observedAgoMs:
        stream.lastObservedAt === null ? null : this.ctx.clock.now() - stream.lastObservedAt,
      outstandingTools:
        showEvents === true ? outstandingTools : outstandingTools.map((event) => preview(event)),
      recent: showEvents === true ? recent : recent.map((event) => preview(event)),
    };
  }

  private header(id: string) {
    return runActivityStreamSchema.parse(
      this.ctx.graph.db
        .query(sql`
      SELECT ${headerColumns} FROM run_activity WHERE id = ?
    `)
        .get(id),
    );
  }

  private end(id: string): void {
    this.ctx.graph.atomic(() => {
      const at = this.ctx.clock.now();
      const { changes } = this.ctx.graph.db
        .query(sql`
        UPDATE run_activity SET ended_at = ?, expires_at = ? WHERE id = ? AND ended_at IS NULL
      `)
        .run(at, at + this.retentionMs, id);
      if (changes > 0) this.schedule(id, at + this.retentionMs);
    }, this.authority);
  }

  private schedule(id: string, at: number): void {
    this.ctx.scheduler.schedule(`agents/activity/${id}`, at, "agents/activity-expire", { id });
  }

  private expire(id: string): void {
    this.ctx.graph.atomic(() => {
      const at = this.ctx.clock.now();
      const { changes } = this.ctx.graph.db
        .query(sql`
        UPDATE run_activity SET expired_at = ? WHERE id = ? AND expired_at IS NULL AND expires_at <= ?
      `)
        .run(at, id, at);
      if (changes === 0) return;
      this.ctx.graph.db.query(sql`DELETE FROM run_activity_events WHERE activity_id = ?`).run(id);
      this.ctx.graph.db
        .query(sql`DELETE FROM run_activity_estimates WHERE activity_id = ?`)
        .run(id);
      this.ctx.scheduler.cancel(`agents/activity/${id}`);
    }, this.authority);
  }
}

// -- Private helpers --

function usageSince(total: RunUsage, previous: RunUsage): RunUsage {
  const since = (now: number | null, before: number | null) =>
    now === null || before === null ? null : now - before;
  const tokens = tokensSince(total, previous);
  const amount = since(total.cost?.amount ?? null, previous.cost?.amount ?? null);

  // A total that shrank was reset by the harness, so it already covers only this invocation.
  if ((amount !== null && amount < 0) || tokenRegression(tokens)) return total;
  return runUsageSchema.parse({
    ...total,
    ...tokens,
    // Trim binary floating point noise; harnesses report far coarser amounts.
    cost: amount === null ? null : { ...total.cost, amount: Number(amount.toFixed(10)) },
  });
}

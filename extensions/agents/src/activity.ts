import { Fault, isFault, jsonSchema, sql, type Context, type Json, type Node } from "@botlake/core";
import {
  isUnretainedExternalParticipant,
  retireExternalIdentity,
} from "@botlake/extension-identity";
import { workAttributes } from "@botlake/extension-work";
import {
  agentMetadataSchema,
  providerSchema,
  runUsageSchema,
  type NativeRegistration,
  type RunUsage,
} from "@botlake/native-session";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { z } from "zod";

import {
  admitText,
  boundaries,
  eventKey,
  textExcerpt,
  type ActivityEntry,
  type CaptureSource,
} from "./activity-capture.ts";
import type { ActivityRead } from "./activity-cli.ts";
import { ActivityInspection, utcDay, type ActivityListPage } from "./activity-inspection.ts";
import {
  activityCutoff,
  activityEventAbsence,
  advanceActivityCutoff,
  appendActivityEvent,
  appendActivityEstimate,
  confirmActivityErased,
  discardActivityStream,
  initializeActivityLedger,
  readActivityTotals,
  readActivityEstimatedCost,
  redactActivityEvent,
  removedActivityDays,
  removeNextActivityDay,
  replaceActivityUsage,
  settleActivityText,
  type ActivityTotalsFilter,
} from "./activity-ledger.ts";
import type { ActivityRetention, ActivityTextLedger, ActivityWrite } from "./activity-retention.ts";
import type { ActivityTextStore, TextRef } from "./activity-text/index.ts";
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
  agentRelations,
  runActivityAttributes,
  runActivityRelations,
  type runActivityStreamSchema,
  type RunActivityOptions,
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
const usageJson = z.string().transform((value) => runUsageSchema.parse(JSON.parse(value)));
const totals = z.compile(z.object({ usage: usageJson }));
const historicalDelta = z.compile(z.object({ at: z.number().int(), usage: usageJson }));
const observedModel = z.compile(z.object({ model: agentMetadataSchema.shape.model }).nullish());
const cumulativeProviders = new Set(["claude", "codex"]);
const refRows = z.array(z.object({ sequence: z.number(), at: z.number(), binding: z.string() }));
const number = z.number().int();
const dayMs = 86_400_000;
const sweepEveryMs = 60_000;
export { sweepEveryMs };
type Stream = z.infer<typeof runActivityStreamSchema>;
interface CodexBoundary {
  turnId: string | null;
  model: string | null;
}

/** SQL owns log volume; one graph handle survives each stream's eventual expiry. */
export class RunActivity {
  private readonly inspection: ActivityInspection;

  constructor(
    private readonly ctx: Context,
    private readonly authority: symbol,
    private readonly options: RunActivityOptions,
    store: ActivityTextStore,
  ) {
    initializeActivityLedger(ctx.graph.db);
    ctx.graph.db.run(sql`
      CREATE TABLE IF NOT EXISTS run_activity_capture_losses(
        envelope TEXT PRIMARY KEY, lost INTEGER NOT NULL
      );
    `);
    this.inspection = new ActivityInspection(
      ctx.graph.db,
      ctx.clock,
      options,
      store,
      () => this.cutoff(),
      (sequence) => activityEventAbsence(ctx.graph.db, sequence) === "no-longer-retained",
    );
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
        INSERT INTO run_activity(id, run_id, invocation, provider, started_at, seat, repo, tasks, audience)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          handle.id,
          run.id,
          invocation,
          providerSchema.parse(run.attributes[agentAttributes.provider]),
          this.ctx.clock.now(),
          agentMetadataSchema.shape.agentSeat.parse(run.attributes[agentAttributes.seat]) ?? null,
          this.repository(run),
          JSON.stringify(this.tasks(run.id)),
          run.attributes[agentAttributes.external] === true ? "unknown" : "agent",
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
    writes: ActivityWrite[],
  ): "retained" | "discarded" {
    return this.ctx.graph.atomic(() => {
      const boundaryKind = boundaries[input.event];
      const boundary =
        boundaryKind === null ? null : { kind: boundaryKind, turnId: input.turnId ?? null };
      const details = input.activity ?? [];
      const closing = input.event === "agent-end" || input.event === "session-end";
      const rows =
        boundary === null ? details : closing ? [...details, boundary] : [boundary, ...details];
      if (
        input.event === "session-start" &&
        boundary !== null &&
        this.seen(eventKey(input, boundary, 0))
      )
        return "retained";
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
          session_path = COALESCE(?, session_path), capabilities = COALESCE(?, capabilities),
          seat = ?, repo = ?, tasks = ?, audience = ?
        WHERE id = ?
      `)
        .run(
          identity.identity,
          input.nativeSessionId,
          input.sessionPath ?? null,
          input.capabilities === undefined ? null : JSON.stringify(input.capabilities),
          input.agentSeat === undefined ? stream.seat : input.agentSeat,
          this.repository(run),
          JSON.stringify(this.tasks(run.id)),
          input.audience ?? stream.audience,
          stream.id,
        );

      const observed = this.ctx.graph.show(run.id).attributes[agentAttributes.observation];
      const model =
        input.model === undefined ? (observedModel.parse(observed)?.model ?? null) : input.model;
      const loss = input.capture?.lostObservations;
      if (loss !== undefined && input.capture !== undefined)
        this.ctx.graph.db
          .query(sql`
          INSERT OR IGNORE INTO run_activity_capture_losses(envelope, lost) VALUES (?, ?)
        `)
          .run(JSON.stringify([input.provider, input.nativeSessionId, input.capture.id]), loss);
      const codexBoundary =
        stream.provider === "codex" &&
        run.attributes[agentAttributes.external] === true &&
        (input.event === "agent-end" || input.event === "session-end")
          ? {
              turnId: input.turnId ?? null,
              model,
            }
          : null;
      this.append(stream, rows, writes, input, model, codexBoundary);
      if (input.event === "session-end" && run.attributes[agentAttributes.external] === true) {
        if (this.isIsolatedEmptySession(run, stream, identity)) {
          const { graph } = this.ctx;
          discardActivityStream(graph.db, stream.id);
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
      this.append(
        this.header(reference),
        [{ kind: "usage", turnId: null, usage }],
        [],
        null,
        null,
        null,
      );
    }, this.authority);
  }

  settle(run: Node): void {
    const reference = run.attributes[agentAttributes.activity];
    if (typeof reference === "string") this.end(reference);
  }

  list(
    input: Extract<ActivityRead, { operation: "list" }>,
  ): Effect.Effect<ActivityListPage, Fault> {
    return activityFault(this.inspection.list(input, (id) => this.estimatedCost(id)));
  }

  read(input: ActivityRead, retention: ActivityRetention): Effect.Effect<Json, Fault> {
    const read = (): Effect.Effect<unknown, Fault> => {
      switch (input.operation) {
        case "list":
          return this.list(input);
        case "search":
          return this.inspection.search(input);
        case "peek":
          return this.inspection.peek(input, (id) => this.estimatedCost(id));
        case "show":
          return this.inspection.show(input);
        case "status":
          return retention.status;
        case "redact":
          return retention.redact(input.events);
        case "totals":
          return Effect.sync(() => readActivityTotals(this.ctx.graph.db, totalsFilter(input)));
      }
    };
    return activityFault(Effect.suspend(read).pipe(Effect.map((value) => jsonSchema.parse(value))));
  }

  sequence(): number {
    return number.parse(
      this.ctx.graph.db
        .query(sql`
      SELECT COALESCE(MAX(sequence), 0) AS value FROM run_activity_events
    `)
        .values()[0]?.[0],
    );
  }

  textLedger(): ActivityTextLedger {
    const { graph } = this.ctx;
    const { db } = graph;
    const write = <T>(body: () => T) => graph.atomic(body, this.authority);
    const refs = (query: string, ...args: number[]) =>
      refRows.parse(db.query(query).all(...args)).map((row) => asRef(row));
    return {
      writable: ({ sequence, binding }) =>
        db
          .query(sql`
        SELECT 1 FROM run_activity_events WHERE sequence = ? AND text_binding = ? AND text_state = 'pending'
      `)
          .get(sequence, binding) !== null,
      complete: (ref, excerptTokens) => {
        write(() => settleActivityText(db, { ...ref, state: "stored", excerptTokens }));
      },
      gap: (ref, reason) => {
        write(() => settleActivityText(db, { ...ref, state: "gap", reason }));
      },
      markRedacted: (sequence) =>
        write(() => {
          const result = redactActivityEvent(db, sequence);
          return result.kind === "hidden-erase-pending"
            ? { sequence, ref: asRef(result) }
            : result.kind;
        }),
      eraseConfirmed: (ref) => {
        write(() => confirmActivityErased(db, ref));
      },
      pending: (through, after) =>
        refs(
          sql`
        SELECT sequence, at, text_binding AS binding FROM run_activity_events
        WHERE text_state = 'pending' AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT 32
      `,
          after,
          through,
        ),
      erasures: () =>
        refs(sql`
        SELECT sequence, at, text_binding AS binding FROM run_activity_events
        WHERE erase_pending ORDER BY sequence LIMIT 32
      `),
      retire: () => {
        this.cutoff();
        if (this.options.removal)
          write(() => {
            removeNextActivityDay(db);
          });
        return removedActivityDays(db).map((day) => utcDay(day));
      },
      status: () => ({
        gaps: db
          .query(sql`
          SELECT text_reason AS reason, COUNT(*) AS count FROM run_activity_events
          WHERE text_state = 'gap' GROUP BY text_reason ORDER BY text_reason
        `)
          .all(),
        lateRefusals: number.parse(
          db
            .query(sql`
          SELECT COALESCE(SUM(late_refusals), 0) FROM run_activity_days
        `)
            .values()[0]?.[0],
        ),
        retiredUsageRefusals: number.parse(
          db
            .query(sql`
          SELECT COALESCE(SUM(late_usage_refusals), 0) FROM run_activity
        `)
            .values()[0]?.[0],
        ),
        reportedLosses: number.parse(
          db
            .query(sql`
          SELECT COALESCE(SUM(lost), 0) FROM run_activity_capture_losses
        `)
            .values()[0]?.[0],
        ),
      }),
    };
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
              OR text_state <> 'none' OR outcome IS NOT NULL OR truncated <> 0 OR usage IS NOT NULL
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

  private append(
    stream: Stream,
    entries: readonly ActivityEntry[],
    writes: ActivityWrite[],
    source: CaptureSource | null,
    model: string | null,
    codex: CodexBoundary | null,
  ): void {
    if (entries.length === 0) return;
    const db = this.ctx.graph.db;
    const receivedAt = this.ctx.clock.now();
    const at = Math.min(source?.capture?.observedAt ?? receivedAt, receivedAt);
    const removed = this.dayRemoved(at);
    const finalTotal =
      codex === null
        ? undefined
        : entries.findLast((entry) => "usage" in entry && entry.usage.scope === "session");
    for (const [position, entry] of entries.entries()) {
      const key = eventKey(source, entry, position);
      if (!removed && this.seen(key)) continue;
      if (entry.kind === "usage") {
        const rawCumulative = entry.usage.scope === "session" ? entry.usage : undefined;
        // A closed stream's retired figure can no longer be replaced from its detail row.
        // An old sender without a source time must not recreate it and count its delta again.
        if (
          rawCumulative !== undefined &&
          !removed &&
          stream.endedAt !== null &&
          this.refuseRetiredUsage(stream.id)
        )
          continue;
        if (
          rawCumulative !== undefined &&
          codex !== null &&
          !removed &&
          (entry !== finalTotal || !this.observeCodexUsage(stream.id, rawCumulative, codex, at))
        )
          continue;
        const previous =
          rawCumulative !== undefined && cumulativeProviders.has(stream.provider)
            ? this.previousSessionTotal(stream.id)
            : null;
        const usage = previous === null ? entry.usage : usageSince(entry.usage, previous);
        replaceActivityUsage(db, {
          activityId: stream.id,
          eventKey: key,
          at,
          receivedAt,
          turnId: entry.turnId,
          usage,
          ...(rawCumulative === undefined ? {} : { rawCumulative }),
        });
        continue;
      }
      const text = admitText(entry, ["claude", "codex", "pi"].includes(stream.provider));
      const result = appendActivityEvent(db, {
        activityId: stream.id,
        eventKey: key,
        at,
        receivedAt,
        kind: entry.kind,
        turnId: entry.turnId,
        callId: "callId" in entry ? entry.callId : null,
        tool: "tool" in entry ? entry.tool : null,
        role: "role" in entry ? entry.role : null,
        outcome: "outcome" in entry ? entry.outcome : null,
        model,
        truncated: "truncated" in entry && entry.truncated,
        capTruncated: text.capTruncated,
        sourceTruncated: text.sourceTruncated,
        offeredBytes: text.offeredBytes,
        capturedBytes: text.capturedBytes,
        text:
          text.state === "pending"
            ? { state: "pending", binding: text.binding }
            : text.state === "gap"
              ? { state: "gap", reason: text.reason, binding: null }
              : { state: text.state },
      });
      if (result.kind === "accepted" && text.state === "pending")
        writes.push({
          ref: { sequence: result.sequence, day: utcDay(at), binding: text.binding },
          body: text.body,
          excerpt: textExcerpt(text.body, text.field),
          bytes: text.capturedBytes,
        });
    }
  }

  private seen(key: string | null): boolean {
    return (
      key !== null &&
      this.ctx.graph.db
        .query(sql`
      SELECT 1 FROM run_activity_events WHERE event_key = ?
      UNION ALL SELECT 1 FROM run_activity_superseded_usage WHERE event_key = ? LIMIT 1
    `)
        .get(key, key) !== null
    );
  }

  private dayRemoved(at: number): boolean {
    return (
      this.ctx.graph.db
        .query(sql`
      SELECT 1 FROM run_activity_days WHERE day = ? AND removed = 1
    `)
        .get(Math.floor(at / dayMs) * dayMs) !== null
    );
  }

  private refuseRetiredUsage(stream: string): boolean {
    return (
      this.ctx.graph.db
        .query(sql`
      UPDATE run_activity SET late_usage_refusals = late_usage_refusals + 1
      WHERE id = ? AND EXISTS (SELECT 1 FROM run_activity_totals WHERE activity_id = ?)
        AND NOT EXISTS (SELECT 1 FROM run_activity_events WHERE activity_id = ?
          AND kind = 'usage' AND json_extract(usage, '$.scope') = 'session')
    `)
        .run(stream, stream, stream).changes > 0
    );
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
          AND NOT EXISTS (SELECT 1 FROM run_activity_estimate_daily WHERE activity_id = ?)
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
    appendActivityEstimate(this.ctx.graph.db, {
      activityId: id,
      at,
      turnId,
      model,
      tokens,
      usd,
      rateDate,
    });
  }

  private estimatedCost(id: string) {
    return readActivityEstimatedCost(this.ctx.graph.db, id);
  }

  private header(id: string): Stream {
    return this.inspection.header(id);
  }

  private end(id: string): void {
    this.ctx.graph.atomic(() => {
      this.ctx.graph.db
        .query(sql`
        UPDATE run_activity SET ended_at = ? WHERE id = ? AND ended_at IS NULL
      `)
        .run(this.ctx.clock.now(), id);
    }, this.authority);
  }

  private cutoff(): number {
    const { graph, clock } = this.ctx;
    const persisted = activityCutoff(graph.db);
    const proposed = clock.now() - this.options.detailMs;
    if (persisted !== null && persisted >= proposed) return persisted;
    return graph.atomic(() => advanceActivityCutoff(graph.db, proposed), this.authority);
  }

  private tasks(run: string): string[] {
    return this.ctx.graph
      .edges(run, agentRelations.serves)
      .filter((edge) => edge.from_id === run)
      .map((edge) => edge.to_id);
  }

  private repository(run: Node): string | null {
    const metadata = run.attributes[agentAttributes.context];
    if (
      metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      typeof metadata["repo"] === "string"
    )
      return metadata["repo"];
    const repos = new Set(
      this.tasks(run.id).flatMap((task) => {
        const keys = this.ctx.graph.show(task).attributes[workAttributes.repos];
        return keys === undefined ? [] : z.array(z.string()).parse(keys);
      }),
    );
    if (repos.size !== 1) return null;
    return [...repos][0] ?? null;
  }
}

function activityFault<A>(work: Effect.Effect<A, Fault>): Effect.Effect<A, Fault> {
  return Effect.catchCause(work, (cause) => {
    const defect = Cause.findDefect(cause);
    return Result.isSuccess(defect) && isFault(defect.success)
      ? Effect.fail(defect.success)
      : Effect.failCause(cause);
  });
}

function asRef({
  sequence,
  binding,
  at,
}: {
  sequence: number;
  binding: string;
  at: number;
}): TextRef {
  return { sequence, binding, day: utcDay(at) };
}

// -- Private helpers --

function totalsFilter({
  after,
  limit,
  since,
  until,
  run,
  task,
  field,
  tool,
  model,
  outcome,
  kind,
  identity,
  provider,
  seat,
  repo,
}: Extract<ActivityRead, { operation: "totals" }>): ActivityTotalsFilter {
  return {
    after,
    limit,
    ...(since === undefined ? {} : { sinceDay: Math.floor(since / dayMs) * dayMs }),
    ...(until === undefined ? {} : { untilDay: Math.ceil(until / dayMs) * dayMs }),
    ...(run === undefined ? {} : { run }),
    ...(task === undefined ? {} : { task }),
    ...(field === undefined ? {} : { field }),
    ...(tool === undefined ? {} : { tool }),
    ...(model === undefined ? {} : { model }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(kind === undefined ? {} : { kind }),
    ...(identity === undefined ? {} : { identity }),
    ...(provider === undefined ? {} : { provider }),
    ...(seat === undefined ? {} : { seat }),
    ...(repo === undefined ? {} : { repo }),
  };
}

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

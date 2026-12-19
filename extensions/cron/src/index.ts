import {
  jsonSchema,
  sql,
  encode,
  Fault,
  defineOp,
  type Json,
  type Context,
  type Extension,
} from "@botlake/core";
import { awake, SleptThrough, SuspensionUnsupported } from "@botlake/core/promise";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";

import {
  jobSchema,
  occurrencesSchema,
  persistedJob,
  persistedJobsSchema,
  type Job,
} from "./node-model.ts";

export { jobSchema, scheduleSchema, type Job } from "./node-model.ts";

const wakeSchema = z.compile(z.object({ job: z.string() }));
const retrySchema = z.compile(z.object({ at: z.number().nullable() }));
const pageOptions = {
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().nonnegative().default(0),
};
const detailOptions = { ...pageOptions, details: z.boolean().default(false) };
const statusOptionsSchema = z.compile(z.strictObject(detailOptions));
const historyOptions = {
  job: z.string().trim().min(1).optional(),
  ...detailOptions,
};
const historyOptionsSchema = z.compile(z.strictObject(historyOptions));
const runOptions = { job: z.string().trim().min(1) };
const runOptionsSchema = z.compile(z.strictObject(runOptions));
const runRowSchema = z.compile(
  z.strictObject({
    id: z.string(),
    job: z.string(),
    scheduled_at: z.number().int(),
    status: z.string(),
  }),
);
const statusRowSchema = z.strictObject({
  id: z.string(),
  next_at: z.number().int(),
  enabled: z.union([z.literal(0), z.literal(1)]),
});
const statusRowsSchema = z.compile(z.array(statusRowSchema));
const statusDetailRowsSchema = z.compile(z.array(statusRowSchema.extend({ spec: z.string() })));
const totalSchema = z.compile(z.strictObject({ total: z.number().int().nonnegative() }));

export interface Occurrence {
  /** Stable identifier for deduplicating external effects. */
  id: string;
  /** Job definition that produced this occurrence. */
  job: string;
  /** Scheduled Unix timestamp in milliseconds. */
  scheduledAt: number;
  /** One-based execution attempt. */
  attempt: number;
  /** Payload from the job definition. */
  payload: Json;
}

export type Action = (ctx: Context, occurrence: Occurrence) => Promise<Json | void> | Json | void;

export function nextFire(schedule: Job["schedule"], after: number): number {
  if ("everyMs" in schedule) return after + schedule.everyMs;

  new Intl.DateTimeFormat("en", { timeZone: schedule.timezone }).format(0);

  return CronExpressionParser.parse(schedule.expression, {
    currentDate: after,
    tz: schedule.timezone,
  })
    .next()
    .getTime();
}

export function defineJob(input: z.input<typeof jobSchema>): Job {
  const job = jobSchema.parse(input);

  nextFire(job.schedule, 0);

  return job;
}

export class Cron {
  private readonly jobs = new Map<string, Job>();
  private readonly active = new Map<string, Promise<void>>();
  private stopping = false;
  private readonly runningJobs = new Map<string, string>();

  constructor(
    private readonly ctx: Context,
    jobs: Job[],
    private readonly actions: Record<string, Action>,
  ) {
    ctx.graph.db.run(sql`
      CREATE TABLE IF NOT EXISTS cron_jobs (
        id TEXT PRIMARY KEY,
        spec TEXT NOT NULL,
        next_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cron_occurrences (
        id TEXT PRIMARY KEY,
        job TEXT NOT NULL REFERENCES cron_jobs(id),
        scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER,
        result TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS cron_due ON cron_occurrences(status, retry_at);
    `);
    for (const input of jobs) {
      const job = defineJob(input);
      if (this.jobs.has(job.id)) throw new Fault("collision", `Duplicate cron job: ${job.id}`);

      if (actions[job.action] === undefined)
        throw new Fault("dependency", `Unknown cron action: ${job.action}`);
      this.jobs.set(job.id, job);
    }
    ctx.scheduler.register("cron/fire", (wake) => {
      const input = wakeSchema.parse(wake.payload);
      this.fire(input.job);
    });
    ctx.scheduler.register("cron/retry", () => {
      this.dispatch();
    });
  }

  start(): void {
    const now = this.ctx.clock.now();
    this.ctx.graph.atomic(() => {
      for (const old of persistedJobsSchema.parse(
        this.ctx.graph.db
          .query(sql`
            SELECT *
            FROM cron_jobs
          `)
          .all(),
      ))
        if (!this.jobs.has(old.id)) {
          this.ctx.graph.db
            .query(sql`
              UPDATE cron_jobs
              SET enabled = 0
              WHERE id = ?
            `)
            .run(old.id);
          this.ctx.scheduler.cancel(`cron/${old.id}`);
          this.ctx.graph.db
            .query(sql`
              UPDATE cron_occurrences
              SET status = 'skipped',
                  error = 'job removed'
              WHERE job = ?
                AND status IN ('pending', 'running')
            `)
            .run(old.id);
        }
      for (const job of this.jobs.values()) {
        const spec = encode(job);
        const raw = this.ctx.graph.db
          .query(sql`
            SELECT *
            FROM cron_jobs
            WHERE id = ?
          `)
          .get(job.id);
        const old = raw === null ? undefined : persistedJob.parse(raw);
        const next =
          old?.spec === spec && old.enabled === 1 ? old.next_at : nextFire(job.schedule, now);
        if (old !== undefined && old.spec !== spec)
          this.ctx.graph.db
            .query(sql`
              UPDATE cron_occurrences
              SET status = 'skipped',
                  error = 'job changed'
              WHERE job = ?
                AND status IN ('pending', 'running')
            `)
            .run(job.id);
        this.ctx.graph.db
          .query(sql`
            INSERT INTO cron_jobs
            VALUES (?, ?, ?, 1)
            ON CONFLICT (id) DO UPDATE SET
              spec = excluded.spec,
              next_at = excluded.next_at,
              enabled = 1
          `)
          .run(job.id, spec, next);
        this.ctx.scheduler.schedule(`cron/${job.id}`, next, "cron/fire", { job: job.id });
      }
      this.ctx.graph.db
        .query(sql`
          UPDATE cron_occurrences
          SET status = 'pending',
              retry_at = ?
          WHERE status = 'running'
        `)
        .run(now);
    });
    this.dispatch();
  }

  status(): unknown[] {
    return this.ctx.graph.db
      .query(sql`
        SELECT *
        FROM cron_jobs
        ORDER BY id
      `)
      .all();
  }

  history(job?: string): unknown[] {
    return this.ctx.graph.db
      .query(sql`
        SELECT *
        FROM cron_occurrences
        WHERE (? IS NULL OR job = ?)
        ORDER BY scheduled_at, id
      `)
      .all(job ?? null, job ?? null);
  }

  statusPage(options: z.input<typeof statusOptionsSchema> = {}) {
    const page = statusOptionsSchema.parse(options);
    const rows = this.ctx.graph.db
      .query(sql`
        SELECT id, next_at, enabled${page.details ? sql`, spec` : ""}
        FROM cron_jobs
        ORDER BY id
        LIMIT ? OFFSET ?
      `)
      .all(page.limit, page.offset);
    const total = totalSchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT count(*) AS total
          FROM cron_jobs
        `)
        .get(),
    );
    return {
      items: page.details
        ? statusDetailRowsSchema.parse(rows).map((row) => ({
            id: row.id,
            nextAt: row.next_at,
            enabled: row.enabled === 1,
            definition: jsonSchema.parse(JSON.parse(row.spec)),
          }))
        : statusRowsSchema.parse(rows).map((row) => ({
            id: row.id,
            nextAt: row.next_at,
            enabled: row.enabled === 1,
          })),
      total: total.total,
      nextOffset: page.offset + page.limit < total.total ? page.offset + page.limit : null,
    };
  }

  historyPage(options: z.input<typeof historyOptionsSchema> = {}) {
    const input = historyOptionsSchema.parse(options);
    const rows = occurrencesSchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT id, job, scheduled_at, status, attempt, retry_at,
                 ${input.details ? sql`result, error` : sql`NULL AS result, NULL AS error`}
          FROM cron_occurrences
          WHERE (? IS NULL OR job = ?)
          ORDER BY scheduled_at, id
          LIMIT ? OFFSET ?
        `)
        .all(input.job ?? null, input.job ?? null, input.limit, input.offset),
    );
    const total = totalSchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT count(*) AS total
          FROM cron_occurrences
          WHERE (? IS NULL OR job = ?)
        `)
        .get(input.job ?? null, input.job ?? null),
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        job: row.job,
        scheduledAt: row.scheduled_at,
        status: row.status,
        attempt: row.attempt,
        retryAt: row.retry_at,
        ...(input.details
          ? {
              result: row.result === null ? null : jsonSchema.parse(JSON.parse(row.result)),
              error: row.error,
            }
          : {}),
      })),
      total: total.total,
      nextOffset: input.offset + input.limit < total.total ? input.offset + input.limit : null,
    };
  }

  /**
   * Queue one occurrence of a configured job now, leaving its schedule unchanged.
   * The occurrence follows the job's overlap and retry policies like a scheduled one.
   */
  run(options: z.input<typeof runOptionsSchema>) {
    const input = runOptionsSchema.parse(options);
    const job = this.jobs.get(input.job);
    if (job === undefined) throw new Fault("not-found", `Unknown cron job: ${input.job}`);
    if (this.stopping) throw new Fault("lifecycle", "Cron is stopping");

    const at = this.ctx.clock.now();
    const id = `${job.id}/run-${at}`;
    this.ctx.graph.db
      .query(sql`
        INSERT INTO cron_occurrences (id, job, scheduled_at, status)
        VALUES (?, ?, ?, 'pending')
      `)
      .run(id, job.id, at);
    this.dispatch();
    const row = runRowSchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT id, job, scheduled_at, status
          FROM cron_occurrences
          WHERE id = ?
        `)
        .get(id),
    );
    return { id: row.id, job: row.job, scheduledAt: row.scheduled_at, status: row.status };
  }

  async drain(): Promise<void> {
    while (this.active.size > 0) await Promise.all(this.active.values());
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.drain();
  }

  // -- Private helpers --

  private fire(id: string): void {
    const job = this.jobs.get(id);
    if (job === undefined || this.stopping) return;

    const stored = persistedJob.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT *
          FROM cron_jobs
          WHERE id = ?
        `)
        .get(id),
    );
    const now = this.ctx.clock.now();
    if (stored.next_at > now) return;

    this.ctx.graph.atomic(() => {
      let at = stored.next_at;
      if (job.missed !== "catch-up") {
        if ("everyMs" in job.schedule)
          at += Math.floor((now - at) / job.schedule.everyMs) * job.schedule.everyMs;
        else
          at = Math.max(
            at,
            CronExpressionParser.parse(job.schedule.expression, {
              currentDate: now + 1,
              tz: job.schedule.timezone,
            })
              .prev()
              .getTime(),
          );
      }
      let count = 0;
      do {
        const occurrence = `${job.id}/${at}`;
        const missed = job.missed === "skip" && nextFire(job.schedule, stored.next_at) <= now;
        this.ctx.graph.db
          .query(sql`
            INSERT OR IGNORE INTO cron_occurrences (id, job, scheduled_at, status, error)
            VALUES (?, ?, ?, ?, ?)
          `)
          .run(occurrence, id, at, missed ? "skipped" : "pending", missed ? "missed" : null);
        at = nextFire(job.schedule, at);
        count++;
      } while (job.missed === "catch-up" && at <= now && count < 1000);
      this.ctx.graph.db
        .query(sql`
          UPDATE cron_jobs
          SET next_at = ?
          WHERE id = ?
        `)
        .run(at, id);
      this.ctx.scheduler.schedule(`cron/${id}`, at, "cron/fire", { job: id });
    });
    this.dispatch();
  }

  private dispatch(): void {
    if (this.stopping) return;

    const rows = occurrencesSchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT *
          FROM cron_occurrences
          WHERE status = 'pending'
            AND (retry_at IS NULL OR retry_at <= ?)
          ORDER BY scheduled_at, id
        `)
        .all(this.ctx.clock.now()),
    );
    for (const occurrence of rows) {
      if (this.active.has(occurrence.id)) continue;

      const job = this.jobs.get(occurrence.job);
      if (job === undefined) continue;

      const busy = [...this.runningJobs.values()].includes(job.id);
      if (busy && job.overlap !== "allow") {
        if (job.overlap === "skip" && occurrence.attempt === 0)
          this.ctx.graph.db
            .query(sql`
              UPDATE cron_occurrences
              SET status = 'skipped',
                  error = 'overlap'
              WHERE id = ?
            `)
            .run(occurrence.id);
        continue;
      }
      this.ctx.graph.db
        .query(sql`
          UPDATE cron_occurrences
          SET status = 'running',
              attempt = attempt + 1,
              retry_at = NULL
          WHERE id = ?
        `)
        .run(occurrence.id);
      this.runningJobs.set(occurrence.id, job.id);
      const task = this.execute(job, {
        id: occurrence.id,
        job: job.id,
        scheduledAt: occurrence.scheduled_at,
        attempt: occurrence.attempt + 1,
        payload: job.payload,
      }).finally(() => {
        this.active.delete(occurrence.id);
        this.runningJobs.delete(occurrence.id);
        this.dispatch();
      });
      this.active.set(occurrence.id, task);
    }
    const retry = retrySchema.parse(
      this.ctx.graph.db
        .query(sql`
          SELECT min(retry_at) as at
          FROM cron_occurrences
          WHERE status = 'pending'
            AND retry_at > ?
        `)
        .get(this.ctx.clock.now()),
    );
    if (retry.at !== null) this.ctx.scheduler.schedule("cron/retry", retry.at, "cron/retry");
  }

  private async execute(job: Job, occurrence: Occurrence): Promise<void> {
    const outcome = await this.attempt(job, occurrence);
    if (outcome.ok)
      try {
        this.ctx.graph.db
          .query(sql`
            UPDATE cron_occurrences
            SET status = 'succeeded',
                result = ?,
                error = NULL
            WHERE id = ?
          `)
          .run(encode(outcome.result ?? null), occurrence.id);
        return;
      } catch (error) {
        this.fail(job, occurrence, { ok: false, error, slept: false, note: "" });
        return;
      }
    this.fail(job, occurrence, outcome);
  }

  /** Run the action once and settle its outcome; only the action's own failure can be slept. */
  private async attempt(job: Job, occurrence: Occurrence): Promise<Outcome> {
    const action = this.actions[job.action];
    if (action === undefined)
      return {
        ok: false,
        error: new Fault("dependency", `Unknown action ${job.action}`),
        slept: false,
        note: "",
      };
    let started = false;
    let note = "";
    const run = async () => {
      started = true;
      return action(this.ctx, occurrence);
    };
    try {
      const result = await awake(this.ctx.clock, run).catch(async (error: unknown) => {
        // awake refuses before running when sleep is unobservable: run once, unmeasured.
        if (started || !isInstance(error, SuspensionUnsupported)) throw error;
        note = ` (${error.message})`;
        return run();
      });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error, slept: isInstance(error, SleptThrough), note };
    }
  }

  private fail(job: Job, occurrence: Occurrence, outcome: Extract<Outcome, { ok: false }>): void {
    // A failure the host slept through ends the occurrence; the next one is its retry.
    const retry = !outcome.slept && occurrence.attempt <= job.retry.attempts;
    this.ctx.graph.db
      .query(sql`
        UPDATE cron_occurrences
        SET status = ?,
            retry_at = ?,
            error = ?
        WHERE id = ?
      `)
      .run(
        outcome.slept ? "slept" : retry ? "pending" : "failed",
        retry ? this.ctx.clock.now() + job.retry.delayMs : null,
        describe(outcome.error) + outcome.note,
        occurrence.id,
      );
  }
}

type Outcome =
  | { ok: true; result: Json | void }
  | { ok: false; error: unknown; slept: boolean; note: string };

/** Never throws: an uninspectable rejection, such as a revoked proxy, is an ordinary failure. */
function isInstance<T>(value: unknown, type: abstract new (...args: never[]) => T): value is T {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}

/** A history line for any thrown value, and it never throws, so the row always settles. */
function describe(error: unknown): string {
  const lines = [() => String(error), () => Object.prototype.toString.call(error)];
  for (const line of lines) {
    try {
      return line();
    } catch {
      // Try the next, plainer line.
    }
  }
  return `Unprintable ${typeof error}`;
}

export function cron(options: { jobs: Job[]; actions: Record<string, Action> }): Extension {
  return {
    name: "cron",
    source: import.meta.url,
    activate(ctx) {
      const service = new Cron(ctx, options.jobs, options.actions);
      ctx.resource(service);
      const commandSchema = z.compile(
        z.discriminatedUnion("command", [
          z.strictObject({ command: z.literal("status"), ...detailOptions }),
          z.strictObject({ command: z.literal("history"), ...historyOptions }),
          z.strictObject({ command: z.literal("run"), ...runOptions }),
        ]),
      );
      ctx.register(
        defineOp({
          name: "cron",
          about: [
            "Durable calendar and interval schedules with retained occurrence outcomes.",
            "Select a local module exporting cron({jobs, actions}) and define inert jobs with defineJob.",
            "Unchanged definitions retain cadence, and retries accumulate attempts on the same occurrence.",
            "A disabled job retains its last nextAt, which is not a scheduled firing.",
          ].join(" "),
          primer:
            "Recovery is at least once, so deduplicate external effects using the occurrence id.",
          input: commandSchema,
          jsonSchema: { input: commandSchema, output: jsonSchema },
          output: jsonSchema,
          cli: {
            description: "Inspect persisted schedules and occurrence outcomes, or run a job now",
            examples: [
              "bl cron status",
              "bl cron history --job JOB_ID --limit 20",
              "bl cron run JOB_ID",
            ],
            commands: {
              status: {
                description:
                  "Page persisted schedules by ID (times in Unix ms); returns items, total and nextOffset",
                examples: ["bl cron status --limit 20", "bl cron status --details"],
                flags: {
                  details: {
                    type: "boolean",
                    description:
                      "Include decoded persisted definition, possibly large/sensitive (default false)",
                  },
                  limit: {
                    type: "number",
                    description: "Page size: integer, default 20, min 1, max 100",
                  },
                  offset: {
                    type: "number",
                    description:
                      "Zero-based nonnegative integer (default 0); continue at nextOffset",
                  },
                },
              },
              history: {
                description:
                  "Page occurrences by scheduledAt/ID (times in Unix ms); returns items, total and nextOffset",
                examples: ["bl cron history --limit 20", "bl cron history --job tick --details"],
                flags: {
                  job: { type: "string", description: "Filter to one job before paging" },
                  limit: {
                    type: "number",
                    description: "Page size: integer, default 20, min 1, max 100",
                  },
                  offset: {
                    type: "number",
                    description:
                      "Zero-based nonnegative integer (default 0); continue at nextOffset",
                  },
                  details: {
                    type: "boolean",
                    description:
                      "Include decoded result and error fields; may be large (default false)",
                  },
                },
              },
              run: {
                description:
                  "Queue one occurrence of a configured job now without moving its schedule; returns id, job, scheduledAt and status",
                examples: ["bl cron run JOB_ID", "bl cron history --job JOB_ID --details"],
                positionals: [{ name: "job", type: "string", required: true }],
              },
            },
          },
          handler(input) {
            switch (input.command) {
              case "status": {
                const { command: _, ...request } = input;
                return jsonSchema.parse(service.statusPage(request));
              }
              case "history": {
                const { command: _, ...request } = input;
                return jsonSchema.parse(service.historyPage(request));
              }
              case "run":
                return jsonSchema.parse(service.run({ job: input.job }));
            }
          },
        }),
      );
    },
  };
}

export function jobJsonSchema(): unknown {
  return z.toJSONSchema(jobSchema, { io: "input" });
}

export default cron({ jobs: [], actions: {} });

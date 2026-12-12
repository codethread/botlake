import { randomUUID } from "node:crypto";

import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Latch from "effect/Latch";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { decode, encode, Fault, isFault, type Json } from "../core/json.ts";
import { sql } from "../core/sql.ts";
import type { Graph } from "../core/store.ts";
import { failureValue, runLakeEffect } from "../runtime/effect-bridge.ts";
import type { Clock } from "./clock.ts";
import { encodeWake, type WakeDefinition } from "./definition.ts";

const redeliverMs = 1_000;
const noRetry = Effect.succeed("done" as const);
const wakeRow = Schema.Struct({
  key: Schema.String,
  at: Schema.Finite,
  handler: Schema.String,
  payload: Schema.String,
  generation: Schema.String,
  attempts: Schema.Finite,
});
const parseWake = Schema.decodeUnknownSync(wakeRow, { onExcessProperty: "error" });
const parseWakes = Schema.decodeUnknownSync(Schema.Array(wakeRow), { onExcessProperty: "error" });
const parseWakeTime = Schema.decodeUnknownSync(Schema.Int);

export type Wake = {
  -readonly [K in keyof typeof wakeRow.Type]: K extends "payload" ? Json : (typeof wakeRow.Type)[K];
};

/** The persisted payload no longer parses: terminal, never retried. */
const InvalidPayload = Data.TaggedError("InvalidPayload")<{ readonly cause: unknown }>;

type Handler =
  | { readonly kind: "legacy"; readonly run: (wake: Wake) => Promise<void> | void }
  | {
      readonly kind: "native";
      readonly wake: WakeDefinition<never, unknown>;
      readonly run: (
        wake: Wake,
      ) => Effect.Effect<void, Fault | InstanceType<typeof InvalidPayload>>;
    };

export class Scheduler {
  private readonly handlers = new Map<string, Handler>();
  private readonly inFlight = new Map<string, Wake>();
  private abandoned = false;
  private revoked = false;
  private readonly changed = Latch.makeUnsafe();
  private active = false;
  private tickRequested = false;
  private running: Promise<void> | undefined;
  private deliveries: FiberSet.FiberSet<void, never> | undefined;

  constructor(
    private readonly graph: Graph,
    private readonly clock: Clock,
    private readonly report: (error: Error) => void,
    private readonly fatal: (error: Error) => void,
  ) {}

  register(name: string, run: (wake: Wake) => Promise<void> | void): void {
    this.registerHandler(name, { kind: "legacy", run });
  }

  registerWake<P>(
    wake: WakeDefinition<never, P>,
    run: (payload: P) => Effect.Effect<void, Fault>,
  ): void {
    this.registerHandler(wake.name, {
      kind: "native",
      wake,
      run: ({ payload }) =>
        Effect.try({
          try: () => wake.parse(payload),
          catch: (cause) => new InvalidPayload({ cause }),
        }).pipe(Effect.flatMap((data) => run(data))),
    });
  }

  schedule(key: string, at: number, handler: string, payload: Json = {}): string {
    if (!this.handlers.has(handler))
      throw new Fault("dependency", `Unknown wake handler: ${handler}`);
    return this.persist(key, at, handler, payload);
  }

  scheduleWake<I>(
    key: string,
    at: number,
    wake: WakeDefinition<I, unknown>,
    payload: NoInfer<I>,
  ): void {
    const handler = this.handlers.get(wake.name);
    if (handler?.kind !== "native" || handler.wake !== wake)
      throw new Fault("dependency", `Wake definition is not registered: ${wake.name}`);
    this.persist(key, at, wake.name, encodeWake(wake, payload));
  }

  private registerHandler(name: string, handler: Handler): void {
    if (this.handlers.has(name)) throw new Fault("collision", `Duplicate wake handler: ${name}`);
    this.handlers.set(name, handler);
  }

  private persist(key: string, at: number, handler: string, payload: unknown): string {
    parseWakeTime(at);
    const generation = randomUUID();
    this.graph.atomic(() => {
      this.graph.db
        .query(sql`
          INSERT INTO wakes
          VALUES (?, ?, ?, ?, ?, 0)
          ON CONFLICT (key) DO UPDATE SET
            at = excluded.at,
            handler = excluded.handler,
            payload = excluded.payload,
            generation = excluded.generation,
            attempts = 0
        `)
        .run(key, at, handler, encode(payload), generation);
      this.graph.afterCommit(() => {
        this.changed.openUnsafe();
      });
    });

    return generation;
  }

  cancel(key: string): boolean {
    return this.graph.atomic(() => {
      const wake = this.graph.db
        .query(sql`
          SELECT *
          FROM wakes
          WHERE key = ?
        `)
        .get(key);
      if (wake === null) return false;

      const parsed = parseWake(wake);
      this.graph.db
        .query(sql`
          DELETE FROM wakes
          WHERE key = ?
        `)
        .run(key);
      this.graph.db
        .query(sql`
          INSERT INTO wake_history (key, generation, status, at)
          VALUES (?, ?, 'cancelled', ?)
        `)
        .run(key, parsed.generation, this.clock.now());
      this.graph.afterCommit(() => {
        this.changed.openUnsafe();
      });
      return true;
    });
  }

  pending(): Wake[] {
    return parseWakes(
      this.graph.db
        .query(sql`
          SELECT *
          FROM wakes
          ORDER BY at, key
        `)
        .all(),
    ).map((wake) => ({ ...wake, payload: decode(wake.payload) }));
  }

  history(): unknown[] {
    return this.graph.db
      .query(sql`
        SELECT *
        FROM wake_history
        ORDER BY sequence
      `)
      .all();
  }

  validate(): void {
    for (const wake of this.pending())
      if (!this.handlers.has(wake.handler))
        throw new Fault("dependency", `Unknown persisted wake handler: ${wake.handler}`);
  }

  start(owner?: Scope.Scope): void {
    if (this.running !== undefined || this.revoked) return;
    this.validate();
    this.active = true;
    const scopeForRun = owner === undefined ? Scope.make() : Scope.fork(owner);
    const work = scopeForRun.pipe(Effect.flatMap((scope) => Scope.use(this.run(), scope)));
    this.running = runLakeEffect(work).finally(() => {
      this.running = undefined;
      this.deliveries = undefined;
      this.tickRequested = false;
    });
  }

  /** Dispatch due wakes now, or request another pass if already dispatching. */
  tick(): void {
    if (!this.active) return;
    this.tickRequested = true;
    this.changed.openUnsafe();
  }

  drain(): Promise<void> {
    // Legacy callers join only deliveries already tracked when they request the drain.
    const pending = this.deliveries === undefined ? [] : [...this.deliveries];
    return runLakeEffect(Effect.asVoid(Fiber.awaitAll(pending)));
  }

  /** Fence dispatch before joining; other owners still need their synchronous revocation. */
  revoke(): void {
    this.revoked = true;
    this.active = false;
  }

  /** Leave every unfinished generation pending; a late Promise has no settlement authority. */
  abandon(): Error[] {
    this.abandoned = true;
    const unfinished = [...this.inFlight.values()].map(
      ({ key, handler, generation }) =>
        new Error(`Shutdown abandoned wake ${key} (${handler}, generation ${generation})`),
    );
    for (const fiber of this.deliveries ?? []) fiber.interruptUnsafe();
    return unfinished;
  }

  stop(): Promise<void> {
    this.active = false;
    this.changed.openUnsafe();
    return this.running ?? runLakeEffect(Effect.void);
  }

  // -- Private helpers --

  private run() {
    return Effect.gen({ self: this }, function* () {
      const deliveries = yield* FiberSet.make<void, never>();
      this.deliveries = deliveries;
      yield* this.drive(deliveries).pipe(
        // Finish each dispatch/rearm turn before returning to the clock or outer tick.
        // The timer wait and handler settlement still suspend normally.
        Effect.provideService(References.PreventSchedulerYield, true),
        Effect.catchCause((cause) => this.failDriver("wake ledger", cause)),
        Effect.ensuring(FiberSet.awaitEmpty(deliveries)),
      );
    });
  }

  private drive(deliveries: FiberSet.FiberSet<void, never>) {
    return Effect.gen({ self: this }, function* () {
      while (this.isActive()) {
        this.changed.closeUnsafe();
        if (this.tickRequested) yield* this.dispatch(deliveries);
        if (this.tickRequested) continue;
        if (!this.isActive()) break;
        const next = this.pending().find((wake) => !this.inFlight.has(wakeIdentity(wake)));
        yield* next === undefined
          ? this.changed.await
          : Effect.acquireUseRelease(
              Effect.sync(() =>
                this.clock.arm(next.at, () => {
                  this.tick();
                }),
              ),
              () => this.changed.await,
              (cancel) => Effect.sync(cancel),
            );
      }
    });
  }

  private isActive(): boolean {
    return this.active;
  }

  private dispatch(deliveries: FiberSet.FiberSet<void, never>) {
    return Effect.gen({ self: this }, function* () {
      this.tickRequested = false;
      const now = this.clock.now();
      for (const wake of this.pending()) {
        if (!this.active || wake.at > now) break;
        const identity = wakeIdentity(wake);
        if (this.inFlight.has(identity)) continue;
        this.inFlight.set(identity, wake);
        // FiberSet.run enters the legacy callback before tracking its pending settlement.
        yield* FiberSet.run(
          deliveries,
          Effect.onExit(this.deliver(wake, now), (exit) =>
            Effect.sync(() => {
              this.inFlight.delete(identity);
              // Only a retry can make a fenced generation eligible again.
              if (Exit.isFailure(exit) || exit.value === "retry") this.changed.openUnsafe();
            }),
          ).pipe(
            Effect.catchCause((cause) => this.failDriver(`wake ${wake.key}`, cause)),
            Effect.asVoid,
          ),
        );
      }
    });
  }

  private deliver(wake: Wake, now: number): Effect.Effect<"done" | "retry"> {
    return Effect.suspend(() => {
      if (!this.active) return noRetry;
      const claim = this.graph.db
        .query(sql`
          UPDATE wakes
          SET at = ?, attempts = attempts + 1
          WHERE key = ?
            AND generation = ?
            AND at <= ?
        `)
        .run(now + redeliverMs, wake.key, wake.generation, now);
      if (claim.changes === 0) return noRetry;

      const handler = this.handlers.get(wake.handler);
      if (handler === undefined)
        throw new Fault("dependency", `Unknown wake handler: ${wake.handler}`);
      const attempt = { ...wake, attempts: wake.attempts + 1 };
      const work: Effect.Effect<
        void,
        Fault | InstanceType<typeof InvalidPayload> | Cause.UnknownError
      > =
        handler.kind === "native"
          ? Effect.suspend(() => handler.run(attempt))
          : Effect.suspend(() => {
              // No yield between claiming the generation and invoking the legacy handler.
              const pending = handler.run(attempt);
              return pending === undefined
                ? Effect.yieldNow
                : Effect.tryPromise((_signal) => pending);
            });
      return work.pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            const failure = Cause.findError(cause);
            return Result.isSuccess(failure) && failure.success instanceof InvalidPayload
              ? this.recordFailure(attempt, { kind: "terminal", cause: failure.success.cause })
              : this.recordFailure(attempt, { kind: "retry", cause: failureValue(cause) });
          },
          onSuccess: () =>
            Effect.sync(() => {
              this.complete(attempt);
              return "done" as const;
            }),
        }),
      );
    });
  }

  private complete(wake: Wake): void {
    if (this.abandoned) return;
    // History describes this attempt even if its handler replaced or cancelled the row.
    this.graph.atomic(() => {
      this.remove(wake);
      this.graph.db
        .query(sql`
          INSERT INTO wake_history (key, generation, status, at)
          VALUES (?, ?, 'completed', ?)
        `)
        .run(wake.key, wake.generation, this.clock.now());
    });
  }

  private remove(wake: Wake): void {
    this.graph.db
      .query(sql`
        DELETE FROM wakes
        WHERE key = ?
          AND generation = ?
      `)
      .run(wake.key, wake.generation);
  }

  private recordFailure(
    wake: Wake,
    failure: { readonly kind: "terminal" | "retry"; readonly cause: unknown },
  ) {
    return Effect.sync(() => {
      if (this.abandoned) return "done" as const;
      const { kind, cause } = failure;
      const error = describe(cause, kind === "terminal");
      this.graph.atomic(() => {
        if (kind === "terminal") this.remove(wake);
        this.graph.db
          .query(sql`
            INSERT INTO wake_history (key, generation, status, at, error)
            VALUES (?, ?, 'failed', ?, ?)
          `)
          .run(wake.key, wake.generation, this.clock.now(), error);
      });
      const { key, generation, handler, attempts } = wake;
      this.report(
        Object.assign(
          new Error(`Wake ${key} (${handler}) failed on attempt ${attempts}`, { cause }),
          {
            key,
            generation,
            handler,
            attempts,
          },
        ),
      );
      return kind === "terminal" ? ("done" as const) : ("retry" as const);
    });
  }

  private failDriver(owner: string, cause: Cause.Cause<unknown>) {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const error = new Error(`Scheduler driver failed (${owner})`, { cause: failureValue(cause) });
    return Effect.sync(() => {
      this.active = false;
      this.changed.openUnsafe();
    }).pipe(
      Effect.andThen(Effect.logError(error.message, cause)),
      Effect.andThen(
        Effect.sync(() => {
          this.fatal(error);
        }),
      ),
    );
  }
}

function wakeIdentity(wake: Wake): string {
  return `${wake.key}/${wake.generation}`;
}

/**
 * A history line for any thrown value, and it never throws: a getter, a revoked proxy or a
 * circular detail must not stop a terminal row being written. A schema refusal keeps its issues;
 * the original value stays on the reported error.
 */
function describe(cause: unknown, issues: boolean): string {
  const lines = [
    () => (issues && isFault(cause) ? `${cause.message}: ${encode(cause.details)}` : String(cause)),
    () => String(cause),
    () => Object.prototype.toString.call(cause),
  ];
  for (const line of lines) {
    try {
      return line();
    } catch {
      // Try the next, plainer line.
    }
  }
  return `Unprintable ${typeof cause}`;
}

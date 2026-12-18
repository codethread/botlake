import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import type { ActivityTextStore, TextBody, TextRef } from "./activity-text/index.ts";
import type { RunActivityOptions } from "./node-model.ts";

export interface ActivityWrite {
  ref: TextRef;
  body: TextBody;
  excerpt: string;
  bytes: number;
}

interface Queued extends ActivityWrite {
  queuedAt: number;
}

type Redaction =
  | "redacted"
  | "already-redacted"
  | "hidden-erase-pending"
  | "no-text"
  | "no-longer-retained"
  | "unknown";
interface PendingErase {
  sequence: number;
  ref: TextRef;
}
export interface ActivityTextLedger {
  writable(ref: TextRef): boolean;
  complete(ref: TextRef, tokens: number): void;
  gap(ref: TextRef, reason: string): void;
  markRedacted(sequence: number): Redaction | PendingErase;
  eraseConfirmed(ref: TextRef): void;
  pending(through: number, after: number): TextRef[];
  erasures(): TextRef[];
  retire(): string[];
  status(): {
    gaps: unknown;
    lateRefusals: number;
    reportedLosses: number;
    retiredUsageRefusals: number;
  };
}

/** Queue ownership is per lake. The ledger is the authority both before and after worker calls. */
export const openActivityRetention = Effect.fnUntraced(function* (
  store: ActivityTextStore,
  options: RunActivityOptions,
  now: () => number,
  ledger: ActivityTextLedger,
) {
  const queue = yield* Queue.unbounded<Queued>();
  const writer = yield* Semaphore.make(1);
  let queuedBytes = 0;
  let queued = 0;
  let stopping = false;
  let writerFailed = false;
  const swept = new Set<string>();

  function submit(writes: readonly ActivityWrite[]): void {
    for (const write of writes) {
      if (stopping) continue;
      if (writerFailed) {
        ledger.gap(write.ref, "writer-failed");
        continue;
      }
      if (queuedBytes + write.bytes > options.queueBytes) {
        ledger.gap(write.ref, "queue-full");
        continue;
      }
      const job = { ...write, queuedAt: now() };
      queuedBytes += write.bytes;
      queued++;
      Queue.offerUnsafe(queue, job);
    }
  }

  const write = Effect.fnUntraced(function* (job: Queued) {
    const deadline = job.queuedAt + options.queueWaitMs;
    yield* writer
      .withPermit(
        Effect.gen(function* () {
          if (!ledger.writable(job.ref)) return;
          const remaining = deadline - now();
          if (remaining <= 0) {
            ledger.gap(job.ref, "queue-timeout");
            return;
          }
          const receipt = yield* store.write(job.ref, job.body, job.excerpt).pipe(
            Effect.timeoutOrElse({
              duration: remaining,
              orElse: () => Effect.succeed({ state: "timeout" as const }),
            }),
          );
          switch (receipt.state) {
            case "stored":
              ledger.complete(job.ref, receipt.excerptTokens);
              break;
            case "unavailable":
              ledger.gap(job.ref, "store-unavailable");
              break;
            case "timeout":
              ledger.gap(job.ref, "queue-timeout");
              break;
          }
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            queuedBytes -= job.bytes;
            queued--;
          }),
        ),
      );
  });

  const erase = Effect.fnUntraced(function* (ref: TextRef) {
    const erased = yield* writer
      .withPermit(
        store.erase(ref).pipe(
          Effect.tap(({ erased: confirmed }) =>
            Effect.sync(() => {
              if (confirmed) ledger.eraseConfirmed(ref);
            }),
          ),
        ),
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: options.readWaitMs,
          orElse: () => Effect.succeed({ erased: false }),
        }),
      );
    return erased.erased;
  });

  const redact = Effect.fnUntraced(function* (sequences: readonly number[]) {
    const marks = sequences.map((sequence) => ({ sequence, mark: ledger.markRedacted(sequence) }));
    const outcomes = yield* Effect.forEach(
      marks,
      ({ sequence, mark }) =>
        typeof mark === "string"
          ? Effect.succeed({ event: sequence, outcome: mark })
          : erase(mark.ref).pipe(
              Effect.map((erased) => ({
                event: sequence,
                outcome: erased ? ("redacted" as const) : ("hidden-erase-pending" as const),
              })),
            ),
      { concurrency: 64 },
    );
    return { outcomes };
  });

  const recover = Effect.fnUntraced(function* (through: number) {
    let after = 0;
    for (;;) {
      const refs = ledger.pending(through, after);
      if (refs.length === 0) break;
      for (const ref of refs) {
        const receipt = yield* store.preview(ref, "head").pipe(
          Effect.timeoutOrElse({
            duration: options.readWaitMs,
            orElse: () => Effect.succeed({ state: "unavailable" as const }),
          }),
        );
        if (receipt.state === "stored") ledger.complete(ref, receipt.excerptTokens);
        else ledger.gap(ref, receipt.state === "missing" ? "interrupted" : "store-unavailable");
        after = ref.sequence;
      }
    }
  });

  const sweep = Effect.gen(function* () {
    for (const day of ledger.retire()) {
      if (swept.has(day)) continue;
      const result = yield* writer.withPermit(store.removeDay(day)).pipe(
        Effect.timeoutOrElse({
          duration: options.readWaitMs,
          orElse: () => Effect.succeed({ removed: false }),
        }),
      );
      if (result.removed) swept.add(day);
    }
    for (const ref of ledger.erasures()) yield* erase(ref);
  });

  const status = Effect.gen(function* () {
    const worker = yield* store.status().pipe(
      Effect.timeoutOrElse({
        duration: options.readWaitMs,
        orElse: () => Effect.succeed({ available: false, days: [] }),
      }),
    );
    return { ...worker, ...ledger.status(), queued, queuedBytes, writerFailed };
  });

  return {
    submit,
    recover,
    sweep,
    status,
    redact,
    run: Effect.forever(Queue.take(queue).pipe(Effect.flatMap((job) => write(job)))).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) writerFailed = true;
        }),
      ),
    ),
    stop(this: void): undefined {
      stopping = true;
    },
  };
});

export type ActivityRetention = Effect.Success<ReturnType<typeof openActivityRetention>>;

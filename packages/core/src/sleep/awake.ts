import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import type { Clock } from "../wakes/clock.ts";
import { sleepEvidence, SuspensionUnsupported, type SleepReading } from "./evidence.ts";

/** Work failed, and the kernel proves the host slept while it ran. */
export class SleptThrough extends Data.TaggedError("SleptThrough")<{
  readonly message: string;
  /** Proven minimum time asleep while the work ran. */
  readonly sleptMs: number;
  /** The work's own failure. */
  readonly cause: unknown;
}> {
  constructor(sleptMs: number, cause: unknown) {
    super({
      message: `Host slept for at least ${seconds(sleptMs)} while this ran: ${describe(cause)}`,
      sleptMs,
      cause,
    });
  }
}

type Observation = Extract<SleepReading, { kind: "reading" }>;

/** Start observing before work runs, or refuse because sleep is unobservable. */
function observeSleep(clock: Clock): Observation | SuspensionUnsupported {
  const before = read(clock);
  return before.kind === "reading" ? before : new SuspensionUnsupported({ message: before.reason });
}

/**
 * Proven minimum sleep since `before`, or null without proof. Evidence lost after the work ran
 * is not proof, so the work's own failure stands.
 */
function sleptSince(clock: Clock, before: Observation): number | null {
  const after = read(clock);
  if (after.kind !== "reading" || after.low <= before.high) return null;
  return Number((after.low - before.high) / 1_000_000n);
}

/**
 * Run work once and say whether a failure happened across host sleep. Success passes through.
 * Typed failures become `SleptThrough` only when kernel clocks prove the host slept while the
 * work ran; otherwise the cause stands unchanged. Defects and interruptions are never changed,
 * and nothing is interrupted on sleep or wake.
 * Fails with `SuspensionUnsupported`, before running the work, when sleep is unobservable.
 */
export const awake = <A, E, R>(
  clock: Clock,
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SleptThrough | SuspensionUnsupported, R> =>
  Effect.suspend((): Effect.Effect<A, E | SleptThrough | SuspensionUnsupported, R> => {
    const before = observeSleep(clock);
    if (before instanceof SuspensionUnsupported) return Effect.fail(before);
    return work.pipe(
      Effect.catchCause((cause): Effect.Effect<never, E | SleptThrough> => {
        if (!Cause.hasFails(cause)) return Effect.failCause(cause);
        const slept = sleptSince(clock, before);
        if (slept === null) return Effect.failCause(cause);
        return Effect.failCause(cause.pipe(Cause.map((error) => new SleptThrough(slept, error))));
      }),
    );
  });

function read(clock: Clock): SleepReading {
  return (
    clock[sleepEvidence]?.() ?? {
      kind: "unsupported",
      reason: "This clock does not observe host sleep",
    }
  );
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.floor(ms / 1000)}s`;
}

/** Never throws: a getter or a revoked proxy must not stop the failure being classified. */
function describe(cause: unknown): string {
  const lines = [
    () => {
      // A message can be any value at runtime, such as a symbol, which interpolation rejects.
      const message: unknown = cause instanceof Error ? cause.message : cause;
      return String(message);
    },
    () => Object.prototype.toString.call(cause),
  ];
  for (const line of lines) {
    try {
      return line();
    } catch {
      // Try the next, plainer line.
    }
  }
  return "an unprintable failure";
}

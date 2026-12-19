import * as DateTime from "effect/DateTime";

import { readHostSleep, sleepEvidence, type SleepReading } from "../sleep/evidence.ts";

export interface Clock {
  now(): number;
  arm(at: number, run: () => void): () => void;
  /** Host sleep since boot; a clock without it cannot observe sleep. Read it through `awake`. */
  readonly [sleepEvidence]?: () => SleepReading;
}

export const systemClock: Clock = {
  now: () => DateTime.toEpochMillis(DateTime.nowUnsafe()),
  [sleepEvidence]: readHostSleep,

  arm(at, run) {
    const timer = setTimeout(run, Math.max(0, Math.min(at - systemClock.now(), 2_147_483_647)));
    return () => {
      clearTimeout(timer);
    };
  },
};

export class ManualClock implements Clock {
  private readonly timers = new Map<symbol, { at: number; run: () => void }>();
  private asleepNs = 0n;
  constructor(private time = 0) {}

  readonly [sleepEvidence] = (): SleepReading => ({
    kind: "reading",
    low: this.asleepNs,
    high: this.asleepNs,
  });

  /** Sleep the host for `ms`: wall time moves on and due timers fire on wake, as they do for real. */
  suspend(ms: number): void {
    this.asleepNs += BigInt(ms) * 1_000_000n;
    this.advance(this.time + ms);
  }

  now(): number {
    return this.time;
  }

  arm(at: number, run: () => void): () => void {
    const key = Symbol("timer");
    this.timers.set(key, { at, run });
    return () => {
      this.timers.delete(key);
    };
  }

  advance(to: number): void {
    if (to < this.time) throw new Error("Clock cannot go backwards");
    this.time = to;
    const due = [...this.timers].filter(([, timer]) => timer.at <= to);
    for (const [key, timer] of due) {
      this.timers.delete(key);
      timer.run();
    }
  }
}

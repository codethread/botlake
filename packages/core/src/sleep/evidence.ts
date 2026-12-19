import { dlopen, FFIType } from "bun:ffi";

import * as Data from "effect/Data";

/** A clock that can observe host sleep exposes a reader under this key. */
export const sleepEvidence = Symbol.for("@botlake/core/sleep-evidence/v1");

/**
 * Nanoseconds the host has spent asleep since boot, bracketed by the reads that took it.
 * Two readings prove sleep between them only when the later `low` exceeds the earlier `high`.
 */
export type SleepReading =
  | { readonly kind: "reading"; readonly low: bigint; readonly high: bigint }
  | { readonly kind: "unsupported"; readonly reason: string };

/** This host or clock cannot observe sleep, so the work was not run. */
export class SuspensionUnsupported extends Data.TaggedError("SuspensionUnsupported")<{
  readonly message: string;
}> {}

let reader: (() => SleepReading) | undefined;

/** The kernel's own sleep accounting. Loaded on first use, so Core import never depends on it. */
export function readHostSleep(): SleepReading {
  reader ??= loadReader();
  return reader();
}

function loadReader(): () => SleepReading {
  if (process.platform !== "darwin")
    return unsupported(`Host sleep is not observable on ${process.platform}`);
  let library;
  try {
    library = dlopen("/usr/lib/libSystem.B.dylib", {
      // Ticks that stop while the host sleeps, and ticks that keep counting through it.
      mach_absolute_time: { args: [], returns: FFIType.u64 },
      mach_continuous_time: { args: [], returns: FFIType.u64 },
      mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
  } catch (error) {
    return unsupported(`Cannot load libSystem to observe host sleep: ${String(error)}`);
  }
  const { mach_absolute_time: awake, mach_continuous_time: total } = library.symbols;
  const timebase = new Uint32Array(2);
  const [numer = 0, denom = 0] = library.symbols.mach_timebase_info(timebase) === 0 ? timebase : [];
  if (numer === 0 || denom === 0) return unsupported("mach_timebase_info failed");
  // Integer ticks convert exactly and monotonically, so conversion adds no jitter.
  const nanoseconds = (ticks: bigint) => (ticks * BigInt(numer)) / BigInt(denom);
  return () => {
    const first = awake();
    const continuous = total();
    const last = awake();
    return bracket(first, continuous, last, nanoseconds);
  };
}

/**
 * Sleep at the middle read lies between these bounds; no threshold is involved. Continuous ticks
 * are never behind the uptime read before them. Before any sleep the later uptime read can pass
 * them, so the lower bound stops at zero.
 */
export function bracket(
  first: bigint,
  continuous: bigint,
  last: bigint,
  nanoseconds: (ticks: bigint) => bigint,
): SleepReading {
  if (first === 0n || last < first || continuous < first)
    return { kind: "unsupported", reason: "Kernel clocks returned an invalid reading" };
  return {
    kind: "reading",
    low: continuous > last ? nanoseconds(continuous - last) : 0n,
    high: nanoseconds(continuous - first),
  };
}

function unsupported(reason: string): () => SleepReading {
  const reading: SleepReading = { kind: "unsupported", reason };
  return () => reading;
}

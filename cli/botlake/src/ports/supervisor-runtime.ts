import * as Context from "effect/Context";

import type { SupervisorFacts as Facts } from "../domain/lake/registry.ts";

export interface MemoryStats {
  readonly rss: number;
  readonly heapTotal: number;
  readonly heapUsed: number;
  readonly external: number;
  readonly arrayBuffers: number;
}

type NativeJobFaults = {
  /** Number of failures in this reclaim stage. */
  readonly count: number;
  /** The last known leader PID (also its PGID). */
  readonly lastPid: number | null;
  /** The most recent OS error, if the failure carried one. */
  readonly lastError: string | null;
};

export interface NativeDiagnostics {
  /** All addon panics, including those counted in a more specific field. */
  readonly panics: number;
  /** Bounded source location; no payload. A concurrent update may hide the sample. */
  readonly lastPanicLocation: string | null;
  /** Exit-notice recipients that unwound; the observer continues serving siblings. */
  readonly exitNoticePanics: number;
  /** PID whose exit notice most recently panicked. */
  readonly lastExitNoticePanicPid: number | null;
  /** Jobs that could not be reclaimed because the reclaim task panicked. */
  readonly jobReclaimPanics: NativeJobFaults;
  /** Jobs for which a reclaim task could not be scheduled. */
  readonly jobReclaimUnscheduled: NativeJobFaults;
  /** Group kill failed; the reclaim task still waits for the leader. */
  readonly jobKillFailures: NativeJobFaults;
  /** A failed exit check ended reclaim without reaping the leader. */
  readonly jobExitCheckFailures: NativeJobFaults;
  /** A failed reap ended reclaim without a confirmed leader status. */
  readonly jobReapFailures: NativeJobFaults;
}

export const InspectNative = Context.Service<() => NativeDiagnostics>("botlake/InspectNative");

export const SupervisorFacts = Context.Service<Facts>("botlake/SupervisorFacts");

export const SupervisorMemory = Context.Service<() => MemoryStats>("botlake/SupervisorMemory");

/** Fresh generation and invocation IDs: 32 lowercase hex digits. */
export const SupervisorIds = Context.Service<() => string>("botlake/SupervisorIds");

/** Whether the prepared runner revokes open streams before the relay closes. Retire at R2. */
export const CoreStreamRevocation = Context.Service<(coreVersion: string | undefined) => boolean>(
  "botlake/CoreStreamRevocation",
);

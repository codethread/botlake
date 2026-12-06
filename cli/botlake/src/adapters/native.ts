import type { ActiveProcess } from "../ports/custody.ts";
import type { JobExit, JobSpec } from "../ports/jobs.ts";

interface Context {
  readonly cwd: string;
  readonly workspace: string;
  readonly worktree: string;
  readonly common: string;
}

/**
 * One workspace's custody. The addon copies `payload` and `env` during the call, so the caller may
 * reuse or mutate them as soon as `request` returns its promise. A rejection carries the message
 * Go would have put in the wire error frame; a fulfilled reply is the operation's result JSON.
 */
export interface NativeCustody {
  request(
    op: string,
    payload: Uint8Array,
    env: Readonly<Record<string, string>>,
  ): Promise<Uint8Array>;
  activeProcesses(): Promise<ActiveProcess[]>;
  /** Exactly null while healthy. */
  fault(): Promise<string | null>;
  /** Terminates every custody tree and refuses later launches. Idempotent. */
  shutdown(): Promise<void>;
}

/** Cancels at most one `runOwnedJob`. Cancelling a finished job does nothing. */
export interface NativeJobCancel {
  cancel(): void;
}

export interface Native {
  resolveContext(cwd: string, workspace: string, worktree: string, common: string): Context;
  defaultWorkspace(cwd: string, workspaceEnv: string): string;
  timeoutMs(duration: string): number;
  /** null means busy. The caller owns a successful descriptor and releases it with closeSync. */
  tryLock(path: string): number | null;
  openCustody(root: string): Promise<NativeCustody>;
  newJobCancel(): NativeJobCancel;
  /**
   * Fulfils with the reaped leader's exit, so the group is not proven gone after a natural exit.
   * The addon copies `spec` during the call. Rejects when the job could not start or the leader's
   * exit could not be established, leaving the group's status unknown. A deadline or `cancel`
   * sends a group kill and then waits for the leader.
   */
  runOwnedJob(spec: JobSpec, cancel: NativeJobCancel): Promise<JobExit>;
}

declare function require(name: "botlake-native.node"): Native;

export function loadNative(): Native {
  try {
    // Keep this literal: bun build --compile resolves and embeds the staged cdylib.
    return require("botlake-native.node");
  } catch (cause) {
    throw new Error(
      `cannot load botlake-native.node: ${String(cause)}; check the native architecture and that the temporary directory is writable`,
      { cause },
    );
  }
}

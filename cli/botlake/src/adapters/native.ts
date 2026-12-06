import { tmpdir } from "node:os";

import type { ActiveProcess, LiveHandle } from "../ports/custody.ts";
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
  sealAndListLive(): Promise<LiveHandle[]>;
  /** Exactly null while healthy. */
  fault(): Promise<string | null>;
  /** Terminates every custody tree and refuses later launches. Idempotent. */
  shutdown(): Promise<void>;
}

/** Cancels at most one `runOwnedJob`. Cancelling a finished job does nothing. */
export interface NativeJobCancel {
  /** Once the promise settles, says whether this job obtained a child to wait on. */
  readonly started: boolean;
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
  /** One pipe with a nonblocking reader. The caller owns both descriptors. */
  openCapturePipe(): { readonly readFd: number; readonly writeFd: number };
  /**
   * Fulfils with the reaped leader's exit, so the group is not proven gone after a natural exit.
   * The addon copies `spec` during the call. Rejects when the job could not start or the leader's
   * exit could not be established, leaving the group's status unknown. A deadline or `cancel`
   * sends a group kill and then waits for the leader.
   */
  runOwnedJob(spec: JobSpec, cancel: NativeJobCancel): Promise<JobExit>;
}

/** The loaded module, not a build-machine path baked in by require.resolve. */
export function addonPath(): string {
  const native = loadNative();
  const path = Object.keys(require.cache).find((key) => require.cache[key]?.exports === native);
  if (path === undefined) throw new Error("cannot locate the loaded botlake native addon");
  return path;
}

export function loadNative(): Native {
  try {
    // Keep this literal: bun build --compile resolves and embeds the staged cdylib.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the N-API bridge implements Native.
    return require("botlake-native.node") as Native;
  } catch (cause) {
    throw new Error(
      `cannot load botlake-native.node: ${String(cause)}; check the native architecture and that the temporary directory is writable (${tmpdir()})`,
      { cause },
    );
  }
}

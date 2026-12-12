import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { ActiveProcess, LiveHandle } from "../ports/custody.ts";
import type { JobExit, JobSpec } from "../ports/jobs.ts";
import type { NativeDiagnostics } from "../ports/supervisor-runtime.ts";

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
  accountHome(): string;
  /** null means busy. The caller owns a successful descriptor and releases it with close. */
  tryLock(path: string): Promise<number | null>;
  nativeDiagnostics(): NativeDiagnostics;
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

interface Loaded {
  readonly native: Native;
  /** The file that was dlopened, not a build-machine path baked in by require.resolve. */
  readonly path: string;
}

const operations = {
  resolveContext: true,
  defaultWorkspace: true,
  timeoutMs: true,
  accountHome: true,
  tryLock: true,
  nativeDiagnostics: true,
  openCustody: true,
  newJobCancel: true,
  openCapturePipe: true,
  runOwnedJob: true,
} satisfies Record<keyof Native, true>;

function isNative(value: unknown): value is Native {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(operations).every((name) => typeof Reflect.get(value, name) === "function")
  );
}

/** The addon is foreign code: check it offers every operation before it is used as Native. */
function foreign(exports: unknown): Native {
  if (!isNative(exports)) throw new Error("the botlake native addon does not implement Native");
  return exports;
}

let loaded: Loaded | undefined;

export function addonPath(): string {
  return load().path;
}

export function loadNative(): Native {
  return load().native;
}

function load(): Loaded {
  if (loaded !== undefined) return loaded;
  try {
    loaded = loadEmbedded() ?? loadStaged();
  } catch (cause) {
    throw new Error(
      `cannot load botlake-native.node: ${String(cause)}; check the native architecture and that the temporary directory is writable (${tmpdir()})`,
      { cause },
    );
  }
  return loaded;
}

/** Source runs resolve the staged addon through NODE_PATH. */
function loadStaged(): Loaded {
  // Keep this literal: bun build --compile resolves and embeds the staged cdylib.
  const native = foreign(require("botlake-native.node"));
  const path = Object.keys(require.cache).find((key) => require.cache[key]?.exports === native);
  if (path === undefined) throw new Error("cannot locate the loaded botlake native addon");
  return { native, path };
}

/**
 * A compiled executable extracts its embedded addon itself instead of letting require do it.
 * Bun (1.4.2 through at least 1.4.5) names its scratch file from the wall clock and a per-process
 * counter, so concurrent cold starts on macOS's microsecond clock collide on O_EXCL and Bun then
 * dlopens the unreachable /$bunfs path.
 */
function loadEmbedded(): Loaded | undefined {
  const embedded = Bun.embeddedFiles
    .map((file) => ("name" in file && typeof file.name === "string" ? file.name : ""))
    .find((name) => /^botlake-native-[^/]+\.node$/u.test(name));
  if (embedded === undefined) return undefined;
  // Embedded names are relative to the bunfs root, which holds the compiled entrypoint.
  const path = extract(readFileSync(join(dirname(Bun.main), embedded)));
  const module: { exports: unknown } = { exports: {} };
  process.dlopen(module, path);
  return { native: foreign(module.exports), path };
}

/**
 * Shares one content-addressed copy per user in a directory under TMPDIR that no other user can
 * write. A writer publishes a complete file by rename, so a concurrent reader finds nothing or a
 * whole copy.
 */
function extract(bytes: Uint8Array): string {
  const owner = process.geteuid?.() ?? 0;
  const dir = join(resolve(tmpdir()), `botlake-${owner}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (cause) {
    if (!hasCode(cause, "EEXIST")) throw cause;
  }
  // lstat: a planted link is never followed.
  const found = lstatSync(dir);
  if (!found.isDirectory() || found.uid !== owner || (found.mode & 0o077) !== 0)
    throw new Error(`${dir} is not a directory private to uid ${owner}`);
  const path = join(dir, `botlake-native-${Bun.hash(bytes).toString(16)}.node`);
  if (holds(path, bytes)) return path;
  const scratch = join(dir, `${process.pid}-${randomUUID()}.partial`);
  try {
    writeFileSync(scratch, bytes, { flag: "wx", mode: 0o600 });
    renameSync(scratch, path);
  } catch (cause) {
    try {
      rmSync(scratch, { force: true });
    } catch {
      // Report the failure that stopped extraction, not the cleanup's.
    }
    throw cause;
  }
  return path;
}

/** Whether `path` is a regular file with exactly these bytes. */
function holds(path: string, bytes: Uint8Array): boolean {
  try {
    return lstatSync(path).isFile() && readFileSync(path).equals(bytes);
  } catch (cause) {
    if (hasCode(cause, "ENOENT")) return false;
    throw cause;
  }
}

function hasCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

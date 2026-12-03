/**
 * Heavy release verification runs detached so gates can poll it: each probe attempt reports the
 * current phase and elapsed time instead of blocking silently for the whole lock wait and run.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

export type Stage = "candidate" | "published";

const verificationSchema = z.object({
  digest: z.string(),
  /** The gate that started this verification; a new gate re-runs a failed verification. */
  gate: z.string(),
  /** Verifications started for this digest and gate, including this one. */
  runs: z.number().int().positive(),
  pid: z.number().int().positive(),
  phase: z.enum(["installing", "queued", "verifying", "passed", "failed"]),
  startedAt: z.iso.datetime(),
  phaseAt: z.iso.datetime(),
  output: z.string().optional(),
});
export type Verification = z.infer<typeof verificationSchema>;
type Phase = Verification["phase"];

function file(evidence: string, stage: Stage): string {
  return join(evidence, `${stage}-verification.json`);
}

export async function readVerification(
  evidence: string,
  stage: Stage,
): Promise<Verification | null> {
  const text = await readFile(file(evidence, stage), "utf8").catch(() => null);
  return text === null ? null : verificationSchema.parse(JSON.parse(text));
}

export async function writeVerification(
  evidence: string,
  stage: Stage,
  state: Verification,
): Promise<void> {
  // Rename so a polling probe never reads a partial file.
  const path = file(evidence, stage);
  await writeFile(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/** The calling process records a phase and becomes the verifier whose liveness polls check. */
export async function enterPhase(
  evidence: string,
  stage: Stage,
  digest: string,
  phase: Phase,
  output?: string,
): Promise<void> {
  const state = await readVerification(evidence, stage);
  // A newer verification of other evidence owns the file now.
  if (state?.digest !== digest) return;
  await writeVerification(evidence, stage, {
    ...state,
    pid: process.pid,
    phase,
    phaseAt: new Date().toISOString(),
    ...(output === undefined ? {} : { output }),
  });
}

export function finished(state: Verification): boolean {
  return state.phase === "passed" || state.phase === "failed";
}

/** A detached worker that died (reboot, kill) leaves an unfinished phase behind. */
export function alive(state: Verification): boolean {
  try {
    process.kill(state.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Start the worker in its own session so it outlives the probe that started it. */
export async function startVerification(options: {
  evidence: string;
  stage: Stage;
  digest: string;
  gate: string;
  runs: number;
  argv: string[];
  cwd: string;
}): Promise<Verification> {
  const at = new Date().toISOString();
  // Recorded before spawning so the worker always finds it; the worker then claims the pid.
  const state: Verification = {
    digest: options.digest,
    gate: options.gate,
    runs: options.runs,
    pid: process.pid,
    phase: "installing",
    startedAt: at,
    phaseAt: at,
  };
  await writeVerification(options.evidence, options.stage, state);
  Bun.spawn(options.argv, {
    cwd: options.cwd,
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
  return state;
}

/** For example "queued for /tmp/agent-cpu.lock for 3m05s (started 4m10s ago)". */
export function describeProgress(state: Verification, lock: string | undefined): string {
  const inPhase = elapsed(state.phaseAt);
  const total = elapsed(state.startedAt);
  const phase =
    state.phase === "installing"
      ? `installing dependencies for ${inPhase}`
      : state.phase === "queued"
        ? `queued for ${lock ?? "the CPU lock"} for ${inPhase}; the verifier has not started`
        : state.phase === "verifying"
          ? `running the verifier for ${inPhase}`
          : state.phase;
  return `${phase} (run ${state.runs}, started ${total} ago)`;
}

export function elapsed(since: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

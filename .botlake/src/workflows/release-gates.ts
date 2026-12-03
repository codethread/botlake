import { userInfo } from "node:os";
import { resolve } from "node:path";

import { defineProbe, type GatePolicy } from "@botlake/extension-work";
import type { GateEventData } from "@botlake/extension-workflow";
import { z } from "zod";

/** Gate and probe helpers shared by the release workflows; their scripts own the mechanics. */
export const repository = resolve(import.meta.dirname, "../../..");
export const user = userInfo().username;
export const cpuLock = "/tmp/agent-cpu.lock";
export const minute = 60_000;

export const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/u);

const verdictSchema = z.object({
  ok: z.boolean(),
  message: z.string().min(1),
  evidence: z.record(z.string(), z.json()).optional(),
});

/** A probe that runs one mode of a release script and reads its { ok, message, evidence } verdict. */
export function scriptProbe<Params extends z.ZodObject>(options: {
  script: string;
  name: string;
  description: string;
  policy: GatePolicy;
  params: Params;
  /** The gate ID lets a polled script tell its own earlier attempts from another gate's. */
  argv: (params: z.infer<Params>, gate: string) => string[];
}) {
  return defineProbe({
    name: options.name,
    description: options.description,
    params: options.params,
    policy: options.policy,
    async run(params, { signal, gate }) {
      const child = Bun.spawn([process.execPath, options.script, ...options.argv(params, gate)], {
        cwd: repository,
        stdout: "pipe",
        stderr: "pipe",
      });
      const kill = () => {
        child.kill();
      };
      signal.addEventListener("abort", kill);
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (code !== 0 && code !== 1)
          throw new Error(`${options.script} exited ${code}: ${stderr.slice(-2000)}`);
        const verdict = verdictSchema.parse(JSON.parse(stdout));
        return {
          outcome: verdict.ok ? "passed" : "failed",
          message: verdict.message,
          evidence: verdict.evidence,
        };
      } finally {
        signal.removeEventListener("abort", kill);
      }
    },
  });
}

export type GateEvent<T extends string> = { type: T; data: GateEventData };

// The engine sends CLEARED and EXHAUSTED only with gate data.
function isGateEvent(event: { type: string }): event is GateEvent<"CLEARED" | "EXHAUSTED"> {
  return event.type === "CLEARED" || event.type === "EXHAUSTED";
}

/** A string fact from a cleared gate's probe evidence. */
export function gateText(event: { type: string }, key: string): string | null {
  if (!isGateEvent(event) || event.data.status.status !== "cleared") return null;
  const value = event.data.status.evidence?.[key];
  return typeof value === "string" ? value : null;
}

export function lastFailure(event: { type: string }): string | null {
  if (!isGateEvent(event)) return null;
  const { status } = event.data;
  return status.status === "exhausted" ? status.last.message : null;
}

/** A boolean fact from a cleared gate's probe evidence. */
export function gateFlag(event: { type: string }, key: string): boolean | null {
  if (!isGateEvent(event) || event.data.status.status !== "cleared") return null;
  const value = event.data.status.evidence?.[key];
  return typeof value === "boolean" ? value : null;
}

/** An actor cleared the gate by hand, overriding its probe. */
export function clearedByActor(event: { type: string }): boolean {
  return (
    isGateEvent(event) &&
    event.data.status.status === "cleared" &&
    event.data.status.via === "actor"
  );
}

export function gateMeta<Context>(
  title: string,
  probe: string,
  params: (context: Context) => Record<string, string | null>,
) {
  return {
    title,
    gate: ({ context }: { context: Context }) => ({ probe, params: params(context) }),
    on: { cleared: "CLEARED", exhausted: "EXHAUSTED" },
  };
}

export function failureNote(failure: string | null): string {
  return failure === null ? "" : `\nThe previous attempt failed: ${failure}`;
}

import { claudeUsage, codexUsage, type RunUsage } from "@botlake/native-session";
import { z } from "zod";

import type { HookToolResult } from "./contract.ts";

/** Hooks run every turn, so only the end of a transcript is read: the totals are written last. */
const TAIL_BYTES = 512 * 1024;

// Undocumented transcript lines: shapes are checked field by field by the shared mappers.
const claudeCostState = z.compile(
  z.object({ totalCostUSD: z.unknown().optional(), modelUsage: z.unknown().optional() }),
);
const codexTokenCount = z.compile(
  z.object({
    payload: z.object({ info: z.object({ total_token_usage: z.unknown() }) }),
  }),
);

const codexCommand = z.compile(
  z.object({
    type: z.string().optional(),
    payload: z.object({
      type: z.literal("item_completed"),
      item: z.object({
        type: z.literal("CommandExecution"),
        id: z.string(),
        status: z.string(),
        exit_code: z.number().nullable().optional(),
        aggregated_output: z.string().optional(),
      }),
    }),
  }),
);

/** Last `cost-state` of a Claude transcript: cumulative for the native session. */
export async function claudeSessionUsage(path: string): Promise<RunUsage | null> {
  const line = await lastLine(path, '"type":"cost-state"');
  const state = claudeCostState.safeParse(line === undefined ? undefined : JSON.parse(line));
  return state.success ? claudeUsage(state.data.totalCostUSD, state.data.modelUsage) : null;
}

/** Last `token_count` of a Codex rollout. Codex reports tokens, never cost. */
export async function codexSessionUsage(path: string): Promise<RunUsage | null> {
  const line = await lastLine(path, '"type":"token_count"');
  const count = codexTokenCount.safeParse(line === undefined ? undefined : JSON.parse(line));
  return count.success ? codexUsage(count.data.payload.info.total_token_usage) : null;
}

/**
 * Outcome of a Codex command, which its PostToolUse hook omits: the rollout already holds the
 * completed item. A line over the tail window is not found, so that call stays completed.
 */
export async function codexToolResult(
  path: string,
  callId: string,
): Promise<HookToolResult | null> {
  const line = await lastLine(path, '"type":"item_completed"', `"id":${JSON.stringify(callId)}`);
  const command = codexCommand.safeParse(line === undefined ? undefined : JSON.parse(line));
  // The markers only prove the id appears somewhere on the line.
  if (!command.success || command.data.payload.item.id !== callId) return null;
  const { status, exit_code, aggregated_output } = command.data.payload.item;
  const failed = status === "failed" || (exit_code ?? 0) !== 0;
  return {
    legacy: { failed, output: aggregated_output ?? "" },
    modern:
      command.data.type === "event_msg" && (status === "completed" || status === "failed")
        ? { outcome: failed ? "failed" : "completed", output: aggregated_output }
        : null,
  };
}

async function lastLine(path: string, ...markers: string[]): Promise<string | undefined> {
  const file = Bun.file(path);
  const end = file.size;
  const start = Math.max(0, end - TAIL_BYTES);
  const lines = (await file.slice(start, end).text()).split("\n");
  // A tail that begins mid-file starts inside a line.
  if (start > 0) lines.shift();
  return lines.findLast((line) => markers.every((marker) => line.includes(marker)));
}

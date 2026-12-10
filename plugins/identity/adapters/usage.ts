import { claudeUsage, codexUsage, type RunUsage } from "@botlake/native-session";
import { z } from "zod";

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

async function lastLine(path: string, marker: string): Promise<string | undefined> {
  const file = Bun.file(path);
  const start = Math.max(0, file.size - TAIL_BYTES);
  const lines = (await file.slice(start).text()).split("\n");
  // A tail that begins mid-file starts inside a line.
  if (start > 0) lines.shift();
  return lines.findLast((line) => line.includes(marker));
}

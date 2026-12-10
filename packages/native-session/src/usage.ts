import { z } from "zod";

import type { RunUsage } from "./index.ts";

const count = z.number().int().nonnegative();
const claudeCost = z.compile(z.number().nonnegative());
const claudeModels = z.compile(
  z.record(
    z.string(),
    z.object({
      inputTokens: count,
      outputTokens: count,
      cacheReadInputTokens: count,
      cacheCreationInputTokens: count,
    }),
  ),
);
const codexTotals = z.compile(
  z.object({
    input_tokens: count,
    cached_input_tokens: count,
    cache_write_input_tokens: count.optional(),
    output_tokens: count,
  }),
);

/**
 * Claude's conversation totals, as found in both the print envelope and the transcript's
 * `cost-state`. The envelope's own `usage` covers one invocation only, so it cannot be used here.
 */
export function claudeUsage(totalCost: unknown, modelUsage: unknown): RunUsage | null {
  const cost = claudeCost.safeParse(totalCost);
  const models = claudeModels.safeParse(modelUsage);
  if (!cost.success && !models.success) return null;

  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  for (const model of Object.values(models.data ?? {})) {
    tokens.inputTokens += model.inputTokens;
    tokens.outputTokens += model.outputTokens;
    tokens.cacheReadTokens += model.cacheReadInputTokens;
    tokens.cacheWriteTokens += model.cacheCreationInputTokens;
  }
  tokens.totalTokens =
    tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;

  return {
    scope: "session",
    ...(models.success ? tokens : unknownTokens),
    cost: cost.success ? { amount: cost.data, currency: "USD" } : null,
  };
}

/**
 * Codex's thread totals, as found in both `turn.completed` and the rollout's `total_token_usage`.
 * Codex reports no cost.
 */
export function codexUsage(totals: unknown): RunUsage | null {
  const parsed = codexTotals.safeParse(totals);
  if (!parsed.success) return null;
  const { input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens } =
    parsed.data;
  return {
    scope: "session",
    // Codex counts cache reads inside its input; Claude and Pi count them apart.
    inputTokens: Math.max(0, input_tokens - cached_input_tokens),
    outputTokens: output_tokens,
    cacheReadTokens: cached_input_tokens,
    cacheWriteTokens: cache_write_input_tokens ?? null,
    totalTokens: input_tokens + output_tokens,
    cost: null,
  };
}

const unknownTokens = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  totalTokens: null,
};

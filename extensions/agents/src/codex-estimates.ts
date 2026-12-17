import type { RunUsage } from "@botlake/native-session";

/** Short-context Standard API rates, USD per million tokens. */
export const rateDate = "2026-12-17";
const standardRates = new Map<string, readonly [input: number, cacheRead: number, output: number]>([
  ["gpt-6.3-astra", [8, 0.4, 40]],
  ["gpt-6.2-astra", [8, 0.4, 40]],
  ["gpt-6.2-sol", [2, 0.1, 10]],
  ["gpt-6.1-sol", [2, 0.1, 10]],
  ["gpt-6.1-terra", [1, 0.05, 5]],
  ["gpt-6-luna", [0.1, 0.01, 0.5]],
  ["gpt-6-astra", [10, 1, 50]],
  ["gpt-6-sol", [2, 0.2, 10]],
]);

const tokenFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
] as const;

export type TokenCounts = Pick<RunUsage, (typeof tokenFields)[number]>;

export function tokensSince(total: TokenCounts, previous: TokenCounts): TokenCounts {
  const since = (field: keyof TokenCounts) => {
    const now = total[field];
    const before = previous[field];
    return now === null || before === null ? null : now - before;
  };
  return {
    inputTokens: since("inputTokens"),
    outputTokens: since("outputTokens"),
    cacheReadTokens: since("cacheReadTokens"),
    cacheWriteTokens: since("cacheWriteTokens"),
    totalTokens: since("totalTokens"),
  };
}

export function sameTokenCounts(left: TokenCounts, right: TokenCounts): boolean {
  return tokenFields.every((field) => left[field] === right[field]);
}

export function tokenRegression(tokens: TokenCounts): boolean {
  return tokenFields.some((field) => (tokens[field] ?? 0) < 0);
}

export function hasTokens(tokens: TokenCounts): boolean {
  return tokenFields.some((field) => (tokens[field] ?? 0) > 0);
}

export function standardUsd(tokens: TokenCounts, model: string | null): number | null {
  const rates = model === null ? undefined : standardRates.get(model);
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens } = tokens;
  if (
    rates === undefined ||
    inputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens !== 0 ||
    outputTokens === null ||
    totalTokens !== inputTokens + cacheReadTokens + outputTokens
  )
    return null;
  // Codex has already separated cache reads from input and included reasoning in output.
  const [input, cacheRead, output] = rates;
  return (inputTokens * input + cacheReadTokens * cacheRead + outputTokens * output) / 1_000_000;
}

// The startup receipt: its shape, the statistics it states and the rules that make it valid.
// A receipt is evidence, so `evaluate` recomputes every figure from the raw samples and trusts
// nothing the receipt says about itself. Used by scripts/plugin-startup.ts, which measures, and by
// its `--check-receipt` mode, which judges a stored receipt.
import { z } from "zod";

/**
 * The immutable pre-migration input: the main commit before any plugin moves to Effect. Plugin
 * code at this commit is what every candidate is compared against; only rewrite this deliberately.
 */
export const baselineSha = "2d3dc8c57fbca981de12ae87743b79ea5f4cd1f0";

/** A candidate may add at most this much to a surface's p95 against the baseline. */
export const limitMs = 10;
export const warmupRounds = 5;
export const sampleRounds = 200;
export const orderRule = `fresh processes in rounds of baseline, candidate, control; each round starts one variant later than the last`;
export const percentileRule = "nearest rank on the sorted samples";

/**
 * The method, fixed before any measurement and stated in every receipt. With 200 samples per
 * variant the nearest-rank p95 is the 190th, so it rests on ten tail samples rather than two.
 */
export const method = `${sampleRounds} samples per variant after ${warmupRounds} discarded rounds; p50 and p95 by nearest rank; budget: candidate p95 minus baseline p95 at most ${limitMs} ms on each budgeted surface; the control (baseline bytes) must stay within ±${limitMs} ms of the baseline p95 on each budgeted surface or the window is inconclusive; active surfaces are recorded, not budgeted`;

export const pluginNames = ["identity", "mail", "paseo", "paseo-mail"] as const;
export type PluginName = (typeof pluginNames)[number];
/**
 * `control` runs the baseline's own bytes from a second copy. It is never the thing under test:
 * any difference between it and `baseline` is the host, so it qualifies the measuring window.
 */
const variants = ["baseline", "candidate", "control"] as const;
export type Variant = (typeof variants)[number];

/**
 * What each plugin is measured on. Claude and Codex run a fresh hook process per event, so their
 * cost is wall time. Pi and Paseo keep the plugin loaded, so their cost is the one-off import to
 * registration, plus the cost of an event the plugin ignores once it is warm. The `active`
 * surfaces run the same hosts against a disposable lake with a real session and a seeded
 * operation, so they include the lake round trip the no-peer surfaces leave out; they are
 * recorded alongside the budget, not held to it.
 */
export const surfacesOf: Record<PluginName, readonly string[]> = {
  identity: [
    "claude-hook",
    "codex-hook",
    "pi-registration",
    "pi-warm-dispatch",
    "claude-active-hook",
    "codex-active-hook",
    "pi-active-session-start",
  ],
  mail: [
    "claude-hook",
    "codex-hook",
    "pi-registration",
    "pi-warm-dispatch",
    "claude-active-hook",
    "codex-active-hook",
    "pi-active-tool-result",
  ],
  paseo: ["paseo-registration", "paseo-warm-dispatch", "paseo-active-lookup"],
  "paseo-mail": ["paseo-registration", "paseo-warm-dispatch", "paseo-active-turn-after"],
};

/**
 * Active surfaces are recorded, not budgeted: they include the lake round trip, which this
 * budget does not govern. Their samples are validated like any other and their deltas are
 * reported, but neither the limit nor the control's drift on them decides the verdict.
 */
export const isRecordedOnly = (surfaceName: string) => surfaceName.includes("-active-");

const text = z.string().min(1);
const shortSha = z.string().regex(/^[0-9a-f]{40}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const perVariant = <T extends z.ZodType>(value: T) =>
  z.object({ baseline: value, candidate: value, control: value });

const stats = z.object({
  n: z.number().int().positive(),
  p50: z.number().positive(),
  p95: z.number().positive(),
});
const surface = z.object({
  name: text,
  /** What a sample times, in words. */
  measures: text,
  /** The command or module each variant ran. */
  subject: perVariant(text),
  fixture: text,
  /** What the subject produced; every sample of every variant had to match it. */
  output: perVariant(text),
  files: perVariant(z.object({ bytes: z.number().int().positive(), sha256: digest })),
  /** Measured samples in the order they ran; warmup is discarded and not listed. */
  samples: z.array(z.object({ variant: z.enum(variants), ms: z.number().positive() })),
  stats: perVariant(stats),
  /** Candidate minus baseline: what the budget is on. */
  delta: z.object({ p50: z.number(), p95: z.number() }),
  /** Control minus baseline on identical bytes: the host's own drift in this window. */
  drift: z.object({ p50: z.number(), p95: z.number() }),
});

export const receiptSchema = z.object({
  schema: z.literal(2),
  plugin: z.enum(pluginNames),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  limit: z.object({
    metric: z.literal("p95 delta, candidate minus baseline"),
    ms: z.number(),
    /** The same limit, either sign, bounds the control's drift for the window to count. */
    controlDriftMs: z.number(),
  }),
  /** The fixed protocol, restated: a receipt that states anything else is not this method's. */
  protocol: z.object({
    warmupRounds: z.literal(warmupRounds),
    sampleRounds: z.literal(sampleRounds),
    order: z.literal(orderRule),
    percentile: z.literal(percentileRule),
    method: z.literal(method),
  }),
  host: z.object({
    platform: text,
    release: text,
    arch: text,
    cpuModel: text,
    cpus: z.number().int().positive(),
    /** Diagnostic only: nothing is decided from load. */
    loadavgBefore: z.array(z.number().nonnegative()).length(3),
    loadavgAfter: z.array(z.number().nonnegative()).length(3),
  }),
  tools: z.object({ bun: text, bunRevision: text, git: text }),
  baseline: z.object({ sha: shortSha, lockSha256: digest }),
  candidate: z.object({ sha: shortSha, dirty: z.boolean(), lockSha256: digest }),
  surfaces: z.array(surface),
});
export type Receipt = z.infer<typeof receiptSchema>;
export type Surface = Receipt["surfaces"][number];

/** Nearest rank: the smallest sample with at least `fraction` of the samples at or below it. */
function percentile(values: number[], fraction: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  const found = sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
  if (found === undefined) throw new Error("percentile of no samples");
  return found;
}

function summarise(samples: Surface["samples"], variant: Variant) {
  const times = samples.filter((entry) => entry.variant === variant).map((entry) => entry.ms);
  return { n: times.length, p50: percentile(times, 0.5), p95: percentile(times, 0.95) };
}

/** The order of one round: each variant leads a third of the rounds, so none owns the warm cache. */
export function roundOrder(round: number): Variant[] {
  const shift = round % variants.length;
  return [...variants.slice(shift), ...variants.slice(0, shift)];
}

/** Build the derived figures of a surface from its raw samples. */
export function derive(samples: Surface["samples"]): Pick<Surface, "stats" | "delta" | "drift"> {
  const baseline = summarise(samples, "baseline");
  const candidate = summarise(samples, "candidate");
  const control = summarise(samples, "control");
  return {
    stats: { baseline, candidate, control },
    delta: { p50: candidate.p50 - baseline.p50, p95: candidate.p95 - baseline.p95 },
    drift: { p50: control.p50 - baseline.p50, p95: control.p95 - baseline.p95 },
  };
}

export interface Verdict {
  /** The receipt cannot be trusted as a measurement. */
  invalid: string[];
  /** The receipt is sound, but the control shows the window could not resolve the budget. */
  inconclusive: string[];
  /** The receipt is sound, the window qualified, and a surface regressed past the limit. */
  overBudget: string[];
}

const sameFigure = (a: number, b: number) => Math.abs(a - b) < 1e-9;

/** What one surface's samples say, or why they cannot be trusted. */
function judgeSurface(receipt: Receipt, entry: Surface): Verdict {
  const where = `${receipt.plugin}/${entry.name}`;
  const verdict: Verdict = { invalid: [], inconclusive: [], overBudget: [] };
  const flag = (problem: string) => verdict.invalid.push(`${where}: ${problem}`);
  // Exactly the stated rounds, each complete, each led by the next variant in turn.
  if (entry.samples.length !== sampleRounds * variants.length)
    flag(
      `has ${entry.samples.length} samples, needs ${sampleRounds} complete rounds of ${variants.length}`,
    );
  const ordered = entry.samples.every(
    (one, index) =>
      one.variant === roundOrder(Math.floor(index / variants.length))[index % variants.length],
  );
  if (!ordered) flag("samples are not the rotating rounds the protocol states");
  if (new Set(Object.values(entry.output)).size !== 1) flag("variants produced different outputs");
  if (
    entry.files.baseline.sha256 !== entry.files.control.sha256 ||
    entry.files.baseline.bytes !== entry.files.control.bytes
  )
    flag("the control is not the baseline's bytes");
  // Figures are only worth recomputing from samples that are the protocol's.
  if (verdict.invalid.length > 0) return verdict;
  const derived = derive(entry.samples);
  for (const variant of variants)
    for (const key of ["n", "p50", "p95"] as const)
      if (!sameFigure(entry.stats[variant][key], derived.stats[variant][key]))
        flag(`stated ${variant} ${key} does not match the samples`);
  for (const group of ["delta", "drift"] as const)
    for (const key of ["p50", "p95"] as const)
      if (!sameFigure(entry[group][key], derived[group][key]))
        flag(`stated ${group} ${key} does not match the samples`);
  if (verdict.invalid.length > 0 || isRecordedOnly(entry.name)) return verdict;
  if (Math.abs(derived.drift.p95) > receipt.limit.controlDriftMs)
    verdict.inconclusive.push(
      `${where}: control p95 drifted ${derived.drift.p95.toFixed(1)} ms from the baseline on identical bytes, beyond ±${receipt.limit.controlDriftMs} ms`,
    );
  if (derived.delta.p95 > receipt.limit.ms)
    verdict.overBudget.push(
      `${where}: p95 ${derived.stats.baseline.p95.toFixed(1)} -> ${derived.stats.candidate.p95.toFixed(1)} ms (+${derived.delta.p95.toFixed(1)}) exceeds +${receipt.limit.ms} ms`,
    );
  return verdict;
}

/** Judge a receipt. Nothing here is a skip: a gap in the evidence is `invalid`. */
export function evaluate(receipt: Receipt): Verdict {
  const verdict: Verdict = { invalid: [], inconclusive: [], overBudget: [] };
  if (receipt.limit.ms !== limitMs || receipt.limit.controlDriftMs !== limitMs)
    verdict.invalid.push(
      `limits are ${receipt.limit.ms} and ${receipt.limit.controlDriftMs} ms, not ${limitMs}`,
    );
  if (receipt.baseline.sha !== baselineSha)
    verdict.invalid.push(`baseline ${receipt.baseline.sha} is not the pinned ${baselineSha}`);
  if (receipt.finishedAt < receipt.startedAt)
    verdict.invalid.push("the run finished before it started");
  const expected = surfacesOf[receipt.plugin];
  const named = receipt.surfaces.map((entry) => entry.name);
  // Element by element: a joined name must never stand in for the surfaces it spells.
  if (named.length !== expected.length || named.some((name, index) => name !== expected[index]))
    verdict.invalid.push(
      `surfaces are ${JSON.stringify(named)}, expected ${JSON.stringify(expected)}`,
    );
  for (const entry of receipt.surfaces) {
    const found = judgeSurface(receipt, entry);
    verdict.invalid.push(...found.invalid);
    verdict.inconclusive.push(...found.inconclusive);
    verdict.overBudget.push(...found.overBudget);
  }
  return verdict;
}

/**
 * Resource plateau criterion for the supervisor soak. Fixed before any run; never tune it
 * against a result. `assess` is pure over saved samples, so a run can be re-judged offline.
 *
 * Compare stationary samples only to the same phase: one paused-reader burst per churn
 * cycle, and steady snapshots after the reader drains. Both use the same limits.
 *
 * Invariants, on every sample (warm-up included): no dropped log line and no stderr write
 * error; one supervisor PID throughout; no faulted custody workspace (a fenced handle is a
 * lost handle); no sampling gap above the phase cadence plus 15 seconds. A growing
 * oldestInvocationMs is expected: the quiet and busy streams live the whole run.
 *
 * Plateau: compare the median of a head band with the median of a tail band, per metric.
 * - Warm-up is skipped. The head band starts after it; the tail band ends at the planned finish.
 * - A median ignores GC saw-teeth and bursts. A band needs at least half its expected samples.
 * - Growth (tail minus head) must not exceed a fixed absolute tolerance. Shrinking never fails.
 * - The runner selects short/hour/day from the requested duration before startup.
 *
 * Why two profiles, with no allowance that accumulates over time: an hour run has a 10 min
 * band, noisy enough to need a roomy tolerance. A day run's 60 min bands are far steadier, and
 * the head-to-tail distance is about 22 h, so a tighter tolerance already refuses a slow leak
 * (RSS: 8 MiB over 22 h, about 0.4 MiB/h; descriptors: 2 over a day). In a 60-minute run,
 * 12 MiB over 40 min cannot distinguish drift below ~18 MiB/h from noise. A tolerance that grew
 * with run length would instead excuse exactly the leak a day run exists to find.
 *
 * inspect counts active custody processes, not terminals. Each custody probe separately checks
 * list-owned ledger rows including terminals; one row is acknowledged at teardown. Gauges
 * that follow offered load (in flight, connections, handlers, upstream) must plateau too, so
 * the soak must offer steady load after warm-up.
 */
import { readdir } from "node:fs/promises";

import { z } from "zod";

import type { System } from "../../tests/blackbox/fixtures/system.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const minute = 60_000;
const hour = 60 * minute;

/** Largest growth of a window median, in the metric's unit, per tolerance set. */
const tolerance = {
  // Memory, bytes
  rss: { hour: 12 * MiB, day: 8 * MiB },
  heapTotal: { hour: 8 * MiB, day: 4 * MiB },
  heapUsed: { hour: 8 * MiB, day: 4 * MiB },
  external: { hour: 4 * MiB, day: 2 * MiB },
  arrayBuffers: { hour: 2 * MiB, day: 1 * MiB },
  // OS counters of the supervisor process
  descriptors: { hour: 4, day: 2 },
  threads: { hour: 2, day: 1 },
  // Native and registry records
  members: { hour: 1, day: 0 },
  custodyProcesses: { hour: 1, day: 0 },
  connections: { hour: 4, day: 2 },
  handlers: { hour: 4, day: 2 },
  upstreamOpen: { hour: 4, day: 2 },
  // Queue depth
  inFlight: { hour: 8, day: 4 },
  logQueuedBytes: { hour: 256 * KiB, day: 128 * KiB },
  listenerQueuedBytes: { hour: 256 * KiB, day: 128 * KiB },
  upstreamQueuedBytes: { hour: 256 * KiB, day: 128 * KiB },
  invocationQueuedBytes: { hour: 256 * KiB, day: 128 * KiB },
} satisfies Record<string, { hour: number; day: number }>;

export type MetricName = keyof typeof tolerance;
const isMetric = (name: string): name is MetricName => name in tolerance;
export const metricNames = Object.keys(tolerance).filter((name) => isMetric(name));

export const policy = {
  intervalMs: 15_000,
  churnMs: 120_000,
  sampleSlackMs: 15_000,
  profiles: {
    // Candidate smoke: head band 5–15 min, tail band the last 10 min.
    short: { minRunMs: 30 * minute, warmupMs: 5 * minute, bandMs: 10 * minute, limit: "hour" },
    // 60 min run less jitter; 50 min steady holds two disjoint 10 min bands.
    hour: { minRunMs: hour, warmupMs: 10 * minute, bandMs: 10 * minute, limit: "hour" },
    // 24 h run: 1 h bands, 22 h apart.
    day: { minRunMs: 24 * hour, warmupMs: hour, bandMs: hour, limit: "day" },
  },
  tolerance,
} as const;

export type Policy = typeof policy;

/** One JSON-serializable observation of the supervisor. */
export interface Sample extends Record<MetricName, number> {
  /** Monotonic milliseconds since the start of the timed workload when `inspect` returned. */
  at: number;
  pid: number;
  uptimeMs: number;
  /** Cumulative log lines the supervisor discarded. */
  droppedLines: number;
  lastWriteError: string | null;
  /** Workspaces whose custody is faulted. */
  custodyFaults: number;
  /** Age of the oldest sampled in-flight invocation, 0 when none. Evidence, not judged. */
  oldestInvocationMs: number;
}

const count = z.number().nonnegative();
const inspection = z.object({
  pid: z.number().int().positive(),
  uptimeMs: count,
  memberCount: count,
  invocations: z.object({
    inFlight: count,
    bufferedBytes: count,
    sample: z.array(z.object({ ageMs: count })),
  }),
  logging: z.object({
    bufferedBytes: count,
    droppedLines: count,
    lastWriteError: z.string().nullable(),
  }),
  listener: z.object({ connections: count, handlers: count, bufferedBytes: count }),
  upstream: z.object({ open: count, bufferedBytes: count }),
  custody: z.object({ activeProcesses: count, faultedWorkspaces: count }),
  memory: z.object({
    rss: count,
    heapTotal: count,
    heapUsed: count,
    external: count,
    arrayBuffers: count,
  }),
});

/** Observe the supervisor through `botlake inspect`, plus the OS's view of its PID. */
export async function sample(host: Pick<System, "botlake">, origin: number): Promise<Sample> {
  const info = inspection.parse(await host.botlake(["inspect"]));
  const at = Math.round(performance.now() - origin);
  const { descriptors, threads } = await osCounters(info.pid);
  return {
    at,
    pid: info.pid,
    uptimeMs: info.uptimeMs,
    ...info.memory,
    descriptors,
    threads,
    members: info.memberCount,
    custodyProcesses: info.custody.activeProcesses,
    connections: info.listener.connections,
    handlers: info.listener.handlers,
    upstreamOpen: info.upstream.open,
    inFlight: info.invocations.inFlight,
    logQueuedBytes: info.logging.bufferedBytes,
    listenerQueuedBytes: info.listener.bufferedBytes,
    upstreamQueuedBytes: info.upstream.bufferedBytes,
    invocationQueuedBytes: info.invocations.bufferedBytes,
    droppedLines: info.logging.droppedLines,
    lastWriteError: info.logging.lastWriteError,
    custodyFaults: info.custody.faultedWorkspaces,
    oldestInvocationMs: Math.max(0, ...info.invocations.sample.map((item) => item.ageMs)),
  };
}

/** A live process has at least one descriptor and thread; zero means the read went wrong. */
const osCount = z.object({ descriptors: z.int().positive(), threads: z.int().positive() });

/** Numeric file descriptors and threads of another process. */
async function osCounters(pid: number): Promise<{ descriptors: number; threads: number }> {
  return osCount.parse(await readOsCounters(pid));
}

async function readOsCounters(pid: number): Promise<{ descriptors: number; threads: number }> {
  if (process.platform === "linux") {
    const [fds, status] = await Promise.all([
      readdir(`/proc/${pid}/fd`),
      Bun.file(`/proc/${pid}/status`).text(),
    ]);
    const threads = /^Threads:\s+(\d+)$/mu.exec(status)?.[1];
    if (threads === undefined) throw new Error(`no Threads line in /proc/${pid}/status`);
    return { descriptors: fds.length, threads: Number(threads) };
  }
  if (process.platform === "darwin") {
    const [fds, threads] = await Promise.all([
      // lsof also lists cwd, txt and mem entries; only numeric descriptors count.
      command(["lsof", "-nP", "-p", String(pid), "-Ff"]),
      // One row per thread under a one-line header.
      command(["ps", "-M", "-p", String(pid)]),
    ]);
    return {
      descriptors: fds.split("\n").filter((line) => /^f\d+$/u.test(line)).length,
      threads: threads.split("\n").filter((line) => line.trim() !== "").length - 1,
    };
  }
  throw new Error(`soak resource counters support linux and darwin, not ${process.platform}`);
}

async function command(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${err.trim()}`);
  return out;
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const low = sorted[(sorted.length - 1) >> 1];
  const high = sorted[sorted.length >> 1];
  if (low === undefined || high === undefined) throw new Error("Empty median band");
  return (low + high) / 2;
}

/** Apply the preselected profile; never downgrade to a shorter run from the observed span. */
export function assess(
  samples: Sample[],
  profileName: keyof typeof policy.profiles,
  durationMs: number,
  cadenceMs: number,
): void {
  const failures: string[] = [];
  const profile = policy.profiles[profileName];
  if (durationMs < profile.minRunMs)
    failures.push(`duration is below the ${minutes(profile.minRunMs)} min minimum`);
  let previous = 0;
  for (const item of samples) {
    if (item.at < previous || item.at - previous > cadenceMs + policy.sampleSlackMs)
      failures.push(`sample gap ${item.at - previous}ms at +${item.at}ms`);
    previous = item.at;
  }
  if (durationMs - previous > cadenceMs + policy.sampleSlackMs)
    failures.push(`missing final samples after +${previous}ms`);
  const pids = new Set(samples.map((item) => item.pid));
  if (pids.size > 1) failures.push(`supervisor PID changed: ${[...pids].join(", ")}`);
  if (samples.some((item) => item.droppedLines > 0)) failures.push("log lines dropped");
  const writeError = samples.find((item) => item.lastWriteError !== null)?.lastWriteError;
  if (writeError !== undefined) failures.push(`stderr write error: ${writeError}`);
  if (samples.some((item) => item.custodyFaults > 0)) failures.push("custody fault reported");
  const headStart = profile.warmupMs;
  const head = samples.filter(
    (item) => item.at >= headStart && item.at < headStart + profile.bandMs,
  );
  const tail = samples.filter((item) => item.at > durationMs - profile.bandMs);
  const needed = profile.bandMs / cadenceMs / 2;
  if (headStart + profile.bandMs > durationMs - profile.bandMs)
    failures.push("steady phase too short for two disjoint bands");
  else if (head.length < needed || tail.length < needed)
    failures.push(`bands hold ${head.length} and ${tail.length} samples, need ${needed}`);
  else
    for (const name of metricNames) {
      const before = median(head.map((item) => item[name]));
      const after = median(tail.map((item) => item[name]));
      const allowed = policy.tolerance[name][profile.limit];
      if (after - before > allowed)
        failures.push(`${name} grew ${before} -> ${after}, above ${allowed}`);
    }

  if (failures.length > 0) throw new Error(`resource plateau failed:\n${failures.join("\n")}`);
}

const minutes = (ms: number): number => Math.round(ms / minute);

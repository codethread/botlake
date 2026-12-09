/**
 * bun scripts/supervisor-soak.ts BOTLAKE DURATION_SECONDS REPORT.json
 *
 * Use absolute or cwd-relative paths to the release artifacts; the matching `bl` must be
 * beside BOTLAKE. Run from a bootstrapped checkout with a fresh report path. All lakes,
 * DBs and the supervisor's BL_HOME are disposable, under TMPDIR. Resource sampling
 * supports macOS and Linux.
 *
 * The verdict is fixed before startup (see the policy in REPORT.json.samples.jsonl):
 * keep one busy and one quiet invocation connected; deliver every numbered event and wake
 * the quiet invocation only on demand. Probe that sibling once per second, even during
 * restarts. Repeatedly replace a different runner, including one intentionally failed
 * recovery; the original custody handle and its numbered output must survive. Sample the
 * supervisor every 15s after drain, and every two minutes during a separate 2 MiB paused
 * reply. Validate that it queued bytes and drained intact. After warm-up, compare head and
 * tail medians of like phases (not single peaks). They must stay within
 * the numerical limits in soak/resources.ts; dropped log lines are not allowed. Validate
 * the final stream/quiet responses, custody cleanup and orderly supervisor exit too.
 *
 * Each run publishes its plan and samples incrementally, then writes REPORT.json atomically
 * with pass/fail, evidence and errors. A journal without a final verdict is NOT a pass.
 * Use 1800 seconds for the candidate smoke, 3600–5400 for the short qualification,
 * 86400 for the detached warning or candidate. Use a private copy of the artifacts and checkout for any run that outlives
 * a worktree. Do not run the early soak and call it candidate evidence.
 */
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, copyFile, cp, open, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { z } from "zod";

import { systemWithExecutables, type System } from "../tests/blackbox/fixtures/system.ts";
import { startCustody } from "./soak/custody.ts";
import { assess, policy, sample, type Sample } from "./soak/resources.ts";
import { setupSibling, startTraffic } from "./soak/traffic.ts";

const [botlake, seconds, reportPath] = z
  .tuple([z.string().min(1), z.coerce.number().int().positive().max(604800), z.string().min(1)])
  .parse(Bun.argv.slice(2));
const profile = seconds >= 86400 ? "day" : seconds >= 3600 ? "hour" : "short";
const report = resolve(reportPath);
const botlakeBin = resolve(botlake);
const bins = { botlake: botlakeBin, bl: join(dirname(botlakeBin), "bl") };
if (existsSync(report)) throw new Error(`Report already exists: ${report}`);
const journalPath = `${report}.samples.jsonl`;
const journal = await open(journalPath, "wx");
const write = async (row: unknown) => {
  await journal.writeFile(`${JSON.stringify(row)}\n`);
};
const startedAt = new Date().toISOString();
const intervals = {
  probeMs: 1000,
  sampleMs: policy.intervalMs,
  churnMs: policy.churnMs,
  maxProbeGapMs: 10000,
  maxSampleGapMs: policy.intervalMs + policy.sampleSlackMs,
};
const samples: Sample[] = [];
const held: Sample[] = [];
const errors: string[] = [];
const artifacts = [];
let host: System | undefined;
let custody: Awaited<ReturnType<typeof startCustody>> | undefined;
let traffic: Awaited<ReturnType<typeof startTraffic>> | undefined;
let steadyStartedAt: string | undefined;
let steadyMs = 0;
let origin = 0;
let stop = false;
function interrupt(signal: NodeJS.Signals) {
  errors.push(`Received ${signal}`);
  stop = true;
}
process.on("SIGTERM", interrupt);
process.on("SIGINT", interrupt);

try {
  for (const [role, path] of Object.entries(bins)) {
    await access(path, constants.X_OK);
    const hash = createHash("sha256");
    for await (const bytes of Bun.file(path).stream()) hash.update(bytes);
    artifacts.push({ role, path, sha256: hash.digest("hex") });
  }
  await write({ startedAt, artifacts, seconds, profile, intervals, policy });
  host = await systemWithExecutables(bins, 20000);
  await write({ home: host.home, stderr: join(host.dir, "supervisor-1.stderr") });
  custody = await startCustody(host);
  traffic = await startTraffic(host, await setupSibling(host));
  await drive(host, custody, traffic);
  await traffic.finish();
  await custody.finish();
  const drained = await sample(host, origin);
  await write({ drained });
  if (
    drained.custodyProcesses !== 0 ||
    drained.inFlight !== 0 ||
    drained.upstreamOpen !== 0 ||
    drained.listenerQueuedBytes + drained.upstreamQueuedBytes + drained.invocationQueuedBytes !==
      0 ||
    drained.droppedLines !== 0 ||
    drained.lastWriteError !== null ||
    drained.custodyFaults !== 0
  )
    throw new Error(`Supervisor did not drain cleanly: ${JSON.stringify(drained)}`);
  assess(samples, profile, seconds * 1000, intervals.sampleMs);
  assess(held, profile, seconds * 1000, intervals.churnMs);
} catch (error) {
  errors.push(detail(error));
} finally {
  traffic?.close();
  try {
    await custody?.stopHeartbeat();
  } catch (error) {
    errors.push(detail(error));
  }
  if (host !== undefined) {
    try {
      await host.stopSupervisor();
    } catch (error) {
      errors.push(detail(error));
    }
    try {
      await copyFile(join(host.dir, "supervisor-1.stderr"), `${report}.stderr`);
      const hostLog = Bun.file(join(host.home, "host.log"));
      if (await hostLog.exists()) await Bun.write(`${report}.host.log`, hostLog);
      const crashes = join(host.home, "lake-crashes");
      if (existsSync(crashes)) await cp(crashes, `${report}.lake-crashes`, { recursive: true });
    } catch (error) {
      errors.push(detail(error));
    }
    try {
      await host.close();
    } catch (error) {
      errors.push(detail(error));
    }
  }
  await journal.close();
}
const verdict = errors.length === 0 ? "pass" : "fail";
const result = {
  verdict,
  errors,
  startedAt,
  endedAt: new Date().toISOString(),
  steadyStartedAt,
  steadyMs,
  seconds,
  profile,
  intervals,
  policy,
  artifacts,
  home: host?.home,
  traffic: traffic?.stats,
  custody: custody?.stats,
  sampleCount: samples.length,
  pressureSamples: held.length,
  journalPath,
};
// The exclusively-created journal reserves this report name for this writer.
await Bun.write(`${report}.tmp`, `${JSON.stringify(result, null, 2)}\n`);
await rename(`${report}.tmp`, report);
console.log(`${verdict}: ${report}`);
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}

async function drive(
  h: System,
  child: Awaited<ReturnType<typeof startCustody>>,
  sibling: Awaited<ReturnType<typeof startTraffic>>,
) {
  const start = performance.now();
  origin = start;
  steadyStartedAt = new Date().toISOString();
  const end = start + seconds * 1000;
  async function maintain() {
    const { sampleMs, churnMs, maxSampleGapMs } = intervals;
    if (churnMs % sampleMs !== 0) throw new RangeError("Churn must align with maintenance ticks");
    const ticksPerChurn = churnMs / sampleMs;
    let previous = start;
    for (let tick = 0; ; tick++) {
      const target = start + tick * sampleMs;
      const wakeAt = Math.min(target, end);
      let now = performance.now();
      while (now < wakeAt) {
        if (stop) return;
        await Bun.sleep(Math.ceil(wakeAt - now));
        now = performance.now();
      }
      if (stop) return;
      if (now - previous > maxSampleGapMs)
        throw new Error(`Maintenance gap ${now - previous}ms exceeds ${maxSampleGapMs}ms`);
      if (target >= end) return;
      // Do not skip, replay, or rebase a tick that missed its slot.
      if (now >= Math.min(target + sampleMs, end))
        throw new Error(`Missed maintenance tick ${tick}: woke ${now - target}ms late`);
      previous = now;

      // Churn is part of every eighth tick, even if the timer initially woke early.
      if (tick % ticksPerChurn === 0) {
        await child.churn(tick === 0);
        const underPressure = await sibling.pressure(() => sample(h, start));
        await write({ held: underPressure });
        // The concurrent ping can queue a few bytes, but only this reply exceeds a MiB.
        if (underPressure.invocationQueuedBytes < 1024 * 1024)
          throw new Error("Paused 2 MiB reply not observed in the invocation queue");
        held.push(underPressure);
      }
      await child.probe();
      const snapshot = await sample(h, start);
      samples.push(snapshot);
      await write({
        elapsedMs: Math.round(performance.now() - start),
        sample: snapshot,
        custody: child.stats,
        traffic: sibling.stats,
      });
    }
  }
  async function probe() {
    const { probeMs, maxProbeGapMs } = intervals;
    let previous = start;
    let target = start;
    while (target < end) {
      if (stop) break;
      const now = performance.now();
      if (now - previous > maxProbeGapMs)
        throw new Error(`Probe gap ${now - previous}ms exceeds ${maxProbeGapMs}ms`);
      previous = now;
      await sibling.probe();
      target = Math.max(target + probeMs, performance.now());
      await Bun.sleep(Math.max(0, Math.ceil(Math.min(end, target) - performance.now())));
    }
    if (!stop && performance.now() - previous > maxProbeGapMs)
      throw new Error(`Final probe gap exceeds ${maxProbeGapMs}ms`);
  }
  // Keep serving the sibling while a different member goes through recovery. Join both
  // bounded operations on failure before dismantling the fixture underneath either one.
  const onLoopError = (error: unknown): never => {
    stop = true;
    throw error;
  };
  const outcomes = await Promise.allSettled([
    probe().catch(onLoopError),
    maintain().catch(onLoopError),
  ]);
  steadyMs = Math.round(performance.now() - start);
  for (const outcome of outcomes)
    if (outcome.status === "rejected")
      throw new Error("Workload loop failed", { cause: outcome.reason });
  if (stop || steadyMs < seconds * 1000) throw new Error(`Stopped short: ${steadyMs}ms`);
}

function detail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const message = error.stack ?? error.message;
  return error.cause === undefined ? message : `${message}\nCaused by: ${detail(error.cause)}`;
}

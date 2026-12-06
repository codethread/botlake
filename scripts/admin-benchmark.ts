// From repo root: TMPDIR=/tmp/claude qlock exec --lock /tmp/agent-cpu.lock -w 180 -- \
//   bun scripts/admin-benchmark.ts [samples-per-binary] > /tmp/claude/admin-benchmark.json
import { cpus, release } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { system } from "../tests/blackbox/fixtures/system.ts";

const samples = z.coerce
  .number()
  .int()
  .min(10)
  .max(1000)
  .parse(Bun.argv[2] ?? 50);
if (Bun.argv.length > 3) throw new Error("usage: bun scripts/admin-benchmark.ts [samples]");
const warmups = 10;
const limitMs = 15;
const host = await system({ supervisor: "go", admin: "go" });
try {
  const bins = { go: host.supervisorBin, bun: join(dirname(host.supervisorBin), "botlake-bun") };
  const env = {
    BL_HOME: host.home,
    HOME: host.dir,
    TMPDIR: host.env["TMPDIR"],
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
  };
  const workspace = await host.workspace("admin-bench", []);
  await host.botlake(["lake", "start", "--workspace", workspace]);

  function run(binary: string, command: string) {
    const start = performance.now();
    const result = Bun.spawnSync([binary, command], {
      cwd: host.dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    const elapsedMs = performance.now() - start;
    if (!result.success || result.stderr.length > 0)
      throw new Error(
        `${binary} ${command}: exit ${String(result.exitCode)}, stderr: ${result.stderr.toString()}`,
      );
    return { elapsedMs, stdout: result.stdout };
  }

  const version = run(bins.go, "--version").stdout;
  if (!run(bins.bun, "--version").stdout.equals(version)) throw new Error("Build versions differ");
  const build = z
    .strictObject({
      cli_build_id: z.string(),
      cli_version: z.string(),
      protocol_version: z.number(),
    })
    .parse(JSON.parse(version.toString()));
  const reference = run(bins.go, "status").stdout;
  const status = (kind: keyof typeof bins) => {
    const { stdout, elapsedMs } = run(bins[kind], "status");
    if (!stdout.equals(reference))
      throw new Error(
        `${kind} status differs from Go against the same supervisor:\n${stdout.toString()}`,
      );
    return elapsedMs;
  };

  const durations: Record<keyof typeof bins, number[]> = { go: [], bun: [] };
  for (let index = 0; index < warmups + samples; index++) {
    const order = index % 2 === 0 ? (["go", "bun"] as const) : (["bun", "go"] as const);
    for (const kind of order) {
      const ms = status(kind);
      if (index >= warmups) durations[kind].push(ms);
    }
  }
  const go = summary(durations.go);
  const bun = summary(durations.bun);
  const passed = bun.p50 <= limitMs;
  console.log(
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        host: {
          platform: process.platform,
          arch: process.arch,
          release: release(),
          cpu: cpus()[0]?.model,
        },
        runtime: Bun.version,
        version: build,
        supervisor: "Go, one active lake in a disposable fixture",
        command: "status",
        measurement:
          "serial process spawn through drained stdout/stderr and exit; Go/Bun order alternates",
        warmupsPerBinary: warmups,
        samplesPerBinary: samples,
        go: { ms: go, samplesMs: durations.go },
        bun: { ms: bun, samplesMs: durations.bun },
        gate: { bunP50LimitMs: limitMs, passed },
      },
      null,
      2,
    ),
  );
  if (!passed)
    throw new Error(`Warm Bun status p50 ${bun.p50.toFixed(3)} ms exceeds ${limitMs} ms`);
} finally {
  await host.close();
}

function summary(durations: number[]) {
  const sorted = durations.toSorted((left, right) => left - right);
  const at = (p: number) => {
    const value = sorted[Math.ceil(p * sorted.length) - 1];
    if (value === undefined) throw new Error("No benchmark samples");
    return value;
  };
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

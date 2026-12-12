// Measure what a plugin costs at start-up, against the pinned pre-migration baseline.
//
//   qlock exec --lock /tmp/agent-cpu.lock -w 1800 -- mise exec -- bun scripts/plugin-startup.ts NAME
//     NAME is identity, mail, paseo or paseo-mail. Needs the CLIs in out/ (`mise run build:cli`).
//     Prints one JSON receipt on stdout and a table on stderr. Exit codes:
//       0 every surface measured validly, the control qualified the window, and no budgeted
//         surface's p95 grew by more than 10 ms (active surfaces are recorded, not budgeted)
//       1 a qualified measurement went over budget
//       2 the run or its receipt is invalid (including a missing or hung host)
//       3 INCONCLUSIVE: the control drifted, so the window cannot resolve the budget; there is
//         no verdict on the candidate and nothing here retries
//   bun scripts/plugin-startup.ts --smoke
//     Deterministic: one round of every surface of every plugin on the built out/plugins, with
//     the candidate as every variant, asserting each answers as its protocol and route require.
//     Says nothing about timing; this is what blackbox runs.
//     --bundles DIR exercises another built marketplace than out/plugins (a seeded fault, in tests).
//   bun scripts/plugin-startup.ts --check-receipt FILE
//     Judge a stored receipt again from its raw samples.
//
// The baseline is `baselineSha` (scripts/plugin-startup/receipt.ts), rebuilt every run from git
// into a scratch directory with its own frozen install, and bundled by its own scripts/plugins.ts,
// so no generated bundle is committed and no earlier scratch directory is trusted. The candidate
// is this checkout's working tree, laid out the same way. A third variant, the control, is the
// baseline's bytes from a second copy: it is never under test, so any difference between it and
// the baseline is the host, and it must stay within the budget either way for the window to count.
// Samples are fresh processes in rotating rounds of the three variants, after discarded warmup
// rounds. Nothing is retried: an over-budget, inconclusive or invalid run is the result.
//
// Each plugin has no-peer surfaces (launch, parse, write and exit on an event answered without
// I/O; import to registration and warm dispatch of a stub host) and active surfaces: the same
// hosts against a disposable lake, a real session and a seeded operation, with setup outside the
// timed interval (scripts/plugin-startup/groups.ts).
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { groupsOf, type Group, type Trees, type Tree } from "./plugin-startup/groups.ts";
import { openLake, type Lake } from "./plugin-startup/lake.ts";
import { Invalid, killDescendants, killUnder, spawn, stopAll } from "./plugin-startup/process.ts";
import {
  baselineSha,
  derive,
  evaluate,
  isRecordedOnly,
  limitMs,
  method,
  orderRule,
  percentileRule,
  sampleRounds,
  warmupRounds,
  pluginNames,
  receiptSchema,
  roundOrder,
  type PluginName,
  type Receipt,
  type Surface,
  type Variant,
} from "./plugin-startup/receipt.ts";

const root = resolvePath(import.meta.dir, "..");
const bun = process.execPath;
const stepWatchdogMs = 300_000;

function requiredEnv(key: string): string {
  const value = process.env[key];
  if (value === undefined) throw new Invalid(`${key} is not set`);
  return value;
}

/** Everything an install or bundle step inherits, minus any lake the caller is inside. */
function ambient(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      value === undefined || key.startsWith("BL_") ? [] : [[key, value]],
    ),
  );
}

const state: { stopping: boolean; scratch?: string; lake?: Promise<Lake>; lakeUp: boolean } = {
  stopping: false,
  lakeUp: false,
};

/** Give a step `ms` to finish; whatever it leaves is for the sweep below to remove. */
async function within(ms: number, step: Promise<unknown>): Promise<void> {
  const gave = { timer: undefined as ReturnType<typeof setTimeout> | undefined };
  const patience = new Promise<void>((done) => {
    gave.timer = setTimeout(done, ms);
  });
  await Promise.race([step.catch(() => {}), patience]);
  clearTimeout(gave.timer);
}

/**
 * Terminate and reap everything in flight, stop the lake, then delete what they used. A lake that
 * is up stops itself. One still being set up was started by the fixture, outside the tracked
 * runner, so it is found as a descendant of this process; its setup then unwinds its own
 * directories, and the sweep removes anything it left under the scratch directory.
 */
async function teardown(): Promise<void> {
  await stopAll();
  if (state.lake !== undefined && state.lakeUp)
    await within(
      30_000,
      state.lake.then((lake) => lake.close()),
    );
  killDescendants(process.pid);
  if (state.lake !== undefined) await within(10_000, state.lake);
  if (state.scratch !== undefined) {
    killUnder(state.scratch);
    rmSync(state.scratch, { recursive: true, force: true });
  }
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.on(signal, () => {
    state.stopping = true;
    void teardown().finally(() => {
      console.error(`\nplugin-startup interrupted by ${signal}`);
      process.exit(code);
    });
  });

/** Lay a tree out as it ships and bundle it with its own scripts/plugins.ts, after a frozen install. */
async function materialise(
  tree: Tree,
  source: { commit: string } | { workingTree: true },
  scratch: string,
): Promise<void> {
  const env = ambient();
  await mkdir(tree.checkout);
  if ("commit" in source) {
    await spawn(
      [
        "bash",
        "-c",
        'set -o pipefail; git archive "$1" | tar -x -C "$2"',
        "_",
        source.commit,
        tree.checkout,
      ],
      { cwd: root, env, watchdogMs: stepWatchdogMs },
    );
  } else {
    // Tracked and unignored files as they are now, uncommitted work included.
    const listed = await spawn(
      ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        env,
        watchdogMs: stepWatchdogMs,
      },
    );
    const files = listed.stdout
      .split("\0")
      .filter((file) => file !== "" && existsSync(join(root, file)));
    const list = join(scratch, `${tree.checkout.split("/").pop()}.files`);
    await writeFile(list, `${files.join("\0")}\0`);
    await spawn(
      [
        "bash",
        "-c",
        'set -o pipefail; tar -cf - --null -T "$1" | tar -x -C "$2"',
        "_",
        list,
        tree.checkout,
      ],
      {
        cwd: root,
        env,
        watchdogMs: stepWatchdogMs,
      },
    );
  }
  await spawn([bun, "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: tree.checkout,
    env,
    watchdogMs: stepWatchdogMs,
  });
  await spawn([bun, "scripts/plugins.ts", tree.bundles], {
    cwd: tree.checkout,
    env,
    watchdogMs: stepWatchdogMs,
  });
}

async function requireBaselineCommit(): Promise<void> {
  const found = Bun.spawnSync(["git", "cat-file", "-e", `${baselineSha}^{commit}`], { cwd: root });
  if (found.exitCode !== 0)
    throw new Invalid(`baseline commit ${baselineSha} is not in this clone; fetch full history`);
}

const sha256 = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

/** Run rotating rounds of fresh processes and keep the figures of the measured ones. */
async function measure(group: Group, warmup: number, rounds: number): Promise<Surface[]> {
  const names = group.surfaces.map(({ name }) => name);
  const samples = new Map<string, Surface["samples"]>(names.map((name) => [name, []]));
  const seen = new Map<string, string>();
  for (let round = -warmup; round < rounds; round++) {
    for (const variant of roundOrder(Math.abs(round))) {
      const result = await group.run(variant);
      for (const name of names) {
        // Every sample must answer the same way, or a faster process may simply have done less.
        const output = result.outputs[name];
        const ms = result.ms[name];
        if (output === undefined || ms === undefined)
          throw new Invalid(`${name} produced no sample`);
        const key = `${variant}/${name}`;
        const first = seen.get(key);
        if (first === undefined) seen.set(key, output);
        else if (first !== output)
          throw new Invalid(`${key} answered differently between samples: ${first} then ${output}`);
        if (round >= 0) samples.get(name)?.push({ variant, ms });
      }
    }
  }
  const files = {
    baseline: await describe(group.file.baseline),
    candidate: await describe(group.file.candidate),
    control: await describe(group.file.control),
  };
  return group.surfaces.map(({ name, measures }) => {
    const list = samples.get(name);
    if (list === undefined) throw new Invalid(`${name} has no samples`);
    const output = (variant: Variant) => {
      const found = seen.get(`${variant}/${name}`);
      if (found === undefined) throw new Invalid(`${variant}/${name} has no output`);
      return found;
    };
    return {
      name,
      measures,
      subject: group.subject,
      fixture: group.fixture,
      output: {
        baseline: output("baseline"),
        candidate: output("candidate"),
        control: output("control"),
      },
      files,
      samples: list,
      ...derive(list),
    };
  });
}

async function describe(file: string) {
  return { bytes: (await stat(file)).size, sha256: await sha256(file) };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      smoke: { type: "boolean" },
      bundles: { type: "string" },
      "check-receipt": { type: "string" },
    },
  });
  if (values["check-receipt"] !== undefined)
    return judge(await readReceipt(values["check-receipt"]));
  const smoke = values.smoke === true;
  const named = z.enum(pluginNames).safeParse(positionals[0]);
  if (
    (smoke ? positionals.length > 0 : !named.success || positionals.length !== 1) ||
    (!smoke && values.bundles !== undefined)
  )
    throw new Invalid(
      `usage: bun scripts/plugin-startup.ts ${pluginNames.join("|")} | --smoke [--bundles DIR] | --check-receipt FILE`,
    );
  const selected: readonly PluginName[] = smoke ? pluginNames : named.success ? [named.data] : [];
  // A lake the caller is inside must not leak into the disposable one or the hooks it runs.
  for (const key of Object.keys(process.env)) if (key.startsWith("BL_")) delete process.env[key];

  // The lake's socket path must stay short, so a long temporary directory is not used for it.
  const base = os.tmpdir().length <= 30 ? os.tmpdir() : "/tmp";
  const scratch = await mkdtemp(join(base, "plugin-startup-"));
  state.scratch = scratch;
  try {
    const trees = await prepareTrees(
      smoke ? (values.bundles ?? join(root, "out/plugins")) : null,
      scratch,
    );
    const quiet = { PATH: requiredEnv("PATH"), HOME: scratch, TMPDIR: scratch };
    // The fixture makes its directories under the temporary directory: keep them in the scratch.
    await mkdir(join(scratch, "lake"));
    process.env["TMPDIR"] = join(scratch, "lake");
    state.lake = openLake(root, scratch);
    const lake = await state.lake;
    state.lakeUp = true;
    const context = { trees, lake, quiet };
    const loadavgBefore = os.loadavg();
    const startedAt = new Date().toISOString();
    const surfaces: Surface[] = [];
    for (const name of selected) {
      const measured: Surface[] = [];
      for (const group of await groupsOf(context, name))
        measured.push(
          ...(await measure(group, smoke ? 0 : warmupRounds, smoke ? 1 : sampleRounds)),
        );
      if (smoke)
        for (const entry of measured)
          console.log(`${name}/${entry.name}: ${entry.output.baseline}`);
      surfaces.push(...measured);
    }
    if (smoke) return 0;
    const [only] = selected;
    const receipt: Receipt = {
      schema: 2,
      plugin: required(only, "plugin"),
      startedAt,
      finishedAt: new Date().toISOString(),
      limit: {
        metric: "p95 delta, candidate minus baseline",
        ms: limitMs,
        controlDriftMs: limitMs,
      },
      protocol: {
        warmupRounds,
        sampleRounds,
        order: orderRule,
        percentile: percentileRule,
        method,
      },
      host: {
        platform: os.platform(),
        release: os.release(),
        arch: os.arch(),
        cpuModel: required(os.cpus()[0]?.model, "cpu model"),
        cpus: os.cpus().length,
        loadavgBefore,
        loadavgAfter: os.loadavg(),
      },
      tools: {
        bun: Bun.version,
        bunRevision: Bun.revision,
        git: (await spawn(["git", "--version"], { cwd: root, env: ambient(), watchdogMs: 30_000 }))
          .stdout,
      },
      baseline: {
        sha: baselineSha,
        lockSha256: await sha256(join(trees.baseline.checkout, "bun.lock")),
      },
      candidate: {
        sha: (
          await spawn(["git", "rev-parse", "HEAD"], {
            cwd: root,
            env: ambient(),
            watchdogMs: 30_000,
          })
        ).stdout,
        dirty:
          (
            await spawn(["git", "status", "--porcelain"], {
              cwd: root,
              env: ambient(),
              watchdogMs: 30_000,
            })
          ).stdout !== "",
        lockSha256: await sha256(join(trees.candidate.checkout, "bun.lock")),
      },
      surfaces,
    };
    console.log(JSON.stringify(receipt));
    return judge(receipt);
  } finally {
    if (!state.stopping) await teardown();
  }
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Invalid(`${what} is missing`);
  return value;
}

/** `built` is the marketplace a smoke pass exercises; null measures baseline against candidate. */
async function prepareTrees(built: string | null, scratch: string): Promise<Trees> {
  if (built !== null) {
    // One pass over what the build already produced: no installs, nothing rebuilt.
    if (!existsSync(join(built, ".claude-plugin/marketplace.json")))
      throw new Invalid(`${built} is missing; run mise run build`);
    const tree = { checkout: root, bundles: resolvePath(built) };
    return { baseline: tree, candidate: tree, control: tree };
  }
  await requireBaselineCommit();
  const trees = {
    baseline: { checkout: join(scratch, "baseline"), bundles: join(scratch, "baseline-plugins") },
    candidate: {
      checkout: join(scratch, "candidate"),
      bundles: join(scratch, "candidate-plugins"),
    },
    control: { checkout: join(scratch, "control"), bundles: join(scratch, "control-plugins") },
  };
  // Every variant is laid out the same way in a sibling directory: where a tree lives changes how
  // fast Bun resolves from it, so a candidate imported in place would not be matched.
  await materialise(trees.baseline, { commit: baselineSha }, scratch);
  await materialise(trees.control, { commit: baselineSha }, scratch);
  await materialise(trees.candidate, { workingTree: true }, scratch);
  return trees;
}

async function readReceipt(file: string): Promise<Receipt> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Invalid(`invalid receipt: cannot read ${file}: ${String(error)}`);
  }
  const parsed = receiptSchema.safeParse(json);
  if (!parsed.success) throw new Invalid(`invalid receipt:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

function judge(receipt: Receipt): number {
  const { invalid, inconclusive, overBudget } = evaluate(receipt);
  const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
  for (const entry of receipt.surfaces)
    console.error(
      `${receipt.plugin}/${entry.name}: n=${entry.stats.candidate.n} p95 ${entry.stats.baseline.p95.toFixed(2)} -> ${entry.stats.candidate.p95.toFixed(2)} ms (${signed(entry.delta.p95)}); p50 ${entry.stats.baseline.p50.toFixed(2)} -> ${entry.stats.candidate.p50.toFixed(2)} ms (${signed(entry.delta.p50)}); control p95 ${signed(entry.drift.p95)}${isRecordedOnly(entry.name) ? " [recorded, not budgeted]" : ""}`,
    );
  if (invalid.length > 0) {
    console.error(`plugin-startup: INVALID receipt:\n  ${invalid.join("\n  ")}`);
    return 2;
  }
  if (inconclusive.length > 0) {
    console.error(
      `plugin-startup: INCONCLUSIVE, no verdict on the candidate; the control (baseline bytes) drifted on a surface, so this window cannot resolve the budget. Report it; do not retry to green:\n  ${inconclusive.join("\n  ")}`,
    );
    return 3;
  }
  if (overBudget.length > 0) {
    console.error(`plugin-startup: OVER BUDGET:\n  ${overBudget.join("\n  ")}`);
    return 1;
  }
  console.error(
    `plugin-startup: ${receipt.plugin} within +${limitMs} ms p95 on every budgeted surface, control qualified`,
  );
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (state.stopping) await new Promise(() => {});
  console.error(
    `plugin-startup: ${error instanceof Invalid ? "invalid: " : ""}${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 2;
}

// scripts/plugin-startup.ts is the timing command for plugin start-up. Host timing is judged
// elsewhere, under the agent lock; these tests pin what is deterministic: the built hooks and
// hosts answer their protocols and active routes, a receipt that is not sound evidence is rejected
// for the right reason, a noisy window is inconclusive rather than a verdict, and a cancelled run
// leaves nothing behind.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Invalid, spawn } from "../../scripts/plugin-startup/process.ts";
import {
  baselineSha,
  derive,
  method,
  isRecordedOnly,
  orderRule,
  percentileRule,
  sampleRounds,
  warmupRounds,
  roundOrder,
  surfacesOf,
  type PluginName,
  type Receipt,
  type Surface,
} from "../../scripts/plugin-startup/receipt.ts";
import { source } from "./fixtures/system.ts";

const command = join(source, "scripts/plugin-startup.ts");
const rounds = sampleRounds;

async function startup(args: string[], env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn([process.execPath, command, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("every built hook, host and active route answers as its protocol requires", async () => {
  const { stdout, stderr, code } = await startup(["--smoke"]);
  expect(code, stderr).toBe(0);
  const lines = stdout.trim().split("\n");
  const expected = Object.entries(surfacesOf).flatMap(([name, surfaces]) =>
    surfaces.map((entry) => `${name}/${entry}: `),
  );
  expect(lines.map((line) => line.slice(0, line.indexOf(": ") + 2))).toEqual(expected);
  const answers = new Map(
    lines.map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]),
  );
  for (const name of ["identity", "mail"]) {
    // A subagent's tool event is answered with an empty object, and no side effect.
    expect(answers.get(`${name}/claude-hook`)).toBe("{}");
    expect(answers.get(`${name}/codex-hook`)).toBe("{}");
    expect(answers.get(`${name}/pi-warm-dispatch`)).toBe("null");
  }
  expect(answers.get("identity/pi-registration")).toContain("session_start");
  expect(answers.get("mail/pi-registration")).toContain("tool_result");
  // The active routes ran against a disposable lake and asserted their results.
  expect(answers.get("identity/claude-active-hook")).toBe("{} and the lake recorded PostToolUse");
  expect(answers.get("identity/codex-active-hook")).toBe("{} and the lake recorded PostToolUse");
  expect(answers.get("identity/pi-active-session-start")).toBe("session registered");
  expect(answers.get("mail/claude-active-hook")).toBe("notice delivered");
  expect(answers.get("mail/codex-active-hook")).toBe("notice delivered");
  expect(answers.get("mail/pi-active-tool-result")).toBe("notice appended");
  // The registered operation and the reply it gives, not just that something registered.
  expect(answers.get("paseo/paseo-registration")).toBe("handle:identity.lookup");
  expect(answers.get("paseo/paseo-warm-dispatch")).toBe('{"status":"no-session"}');
  expect(answers.get("paseo/paseo-active-lookup")).toMatch(
    /^\{"status":"registered","identity":"[a-z-]+"\}$/u,
  );
  expect(answers.get("paseo-mail/paseo-registration")).toBe(
    "hook:agent.archive.after,hook:agent.close.after,hook:agent.turn.after,hook:agent.turn.before",
  );
  expect(answers.get("paseo-mail/paseo-active-turn-after")).toBe("notice sent");
}, 60_000);

/** A short temporary directory keeps the disposable lake's socket path within its limit. */
const shortTmp = () => mkdtemp("/tmp/ps-cancel-");

/** Everything a cancelled run may leave in its temporary directory is the CLI's own addon cache. */
async function leftovers(dir: string) {
  return (await readdir(dir)).filter((name) => !/^botlake-\d+$/u.test(name));
}

const processes = () => Bun.spawnSync(["ps", "-axo", "command="]).stdout.toString().split("\n");

/** Polling bound: a generous upper limit that fails naming what never happened. */
async function until(condition: () => boolean | Promise<boolean>, what: string) {
  const started = Date.now();
  while (!(await condition()))
    if (Date.now() - started > 30_000) throw new Error(`never ${what}`);
    else await Bun.sleep(20);
}

const cancelExitMs = 45_000;

/** Cancel a run once its marker shows a child of it is in flight, and return how it ended. */
async function cancelled(options: {
  env: Record<string, string | undefined>;
  marker: string;
  args?: string[];
}) {
  const child = Bun.spawn([process.execPath, command, "--smoke", ...(options.args ?? [])], {
    env: options.env,
    stdout: "ignore",
    stderr: "pipe",
    stdin: "ignore",
  });
  await until(() => existsSync(options.marker), "reached the blocked step");
  child.kill("SIGTERM");
  // Liveness bound, not a speed claim: a run that never exits fails here by name. It sits below
  // the callers' test timeout, counting the marker wait above, so this message is the one seen.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([
    child.exited,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`the cancelled run did not exit within ${cancelExitMs} ms of SIGTERM`));
      }, cancelExitMs);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
  return { code, stderr: await child.stderr.text() };
}

test("a run cancelled while its fixture is still being set up leaves nothing behind", async () => {
  const dir = await shortTmp();
  try {
    // The fixture packs workspace packages with `bun pm pack`; hold the first one for good.
    const shim = join(dir, "shim");
    const marker = join(dir, "packing");
    await Bun.write(
      join(shim, "bun"),
      `#!/bin/sh\ncase "$*" in *"pm pack"*) echo held > ${marker}; exec sleep 3600.4711;; esac\nexec ${process.execPath} "$@"\n`,
    );
    await chmod(join(shim, "bun"), 0o755);
    const run = await cancelled({
      env: { ...process.env, TMPDIR: dir, PATH: `${shim}:${process.env["PATH"] ?? ""}` },
      marker,
    });
    expect(run.code, run.stderr).toBe(143);
    // Setup cancellation never reaches a lake close (none is up), so no product budget applies:
    // the run just has to exit, which `cancelled` bounds by liveness.
    expect((await leftovers(dir)).filter((name) => name !== "shim" && name !== "packing")).toEqual(
      [],
    );
    const table = processes();
    expect(table.filter((line) => /^(\/bin\/)?sleep 3600\.4711$/u.test(line.trim()))).toEqual([]);
    expect(table.filter((line) => line.includes(dir))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

test("a run cancelled mid-sample stops the sample and removes its scratch", async () => {
  const dir = await shortTmp();
  try {
    // A built marketplace whose Identity hook announces itself, then never answers.
    const bundles = join(dir, "marketplace");
    await cp(join(source, "out/plugins"), bundles, { recursive: true });
    const marker = join(dir, "sampling");
    await Bun.write(
      join(bundles, "botlake-identity/hook.ts"),
      `await Bun.write(${JSON.stringify(marker)}, "held");\nawait Bun.sleep(3_600_000);\n`,
    );
    const run = await cancelled({
      env: { ...process.env, TMPDIR: dir },
      marker,
      args: ["--bundles", bundles],
    });
    expect(run.code, run.stderr).toBe(143);
    expect(
      (await leftovers(dir)).filter((name) => name !== "marketplace" && name !== "sampling"),
    ).toEqual([]);
    expect(processes().filter((line) => line.includes(bundles))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

test("the watchdog reaches a grandchild that outlived its parent and holds the pipe", async () => {
  // The grandchild outlives any plausible run, so only the watchdog can end the wait for output.
  const run = spawn(["/bin/sh", "-c", "/bin/sleep 90.4711 & exit 0"], {
    cwd: "/",
    env: { PATH: process.env["PATH"] ?? "" },
    watchdogMs: 300,
  });
  const failure = await run.then(
    () => null,
    (error: unknown) => error,
  );
  // State barrier: the watchdog's own failure proves it fired, whatever the machine's speed.
  expect(failure).toBeInstanceOf(Invalid);
  expect(String(failure)).toContain("was killed after 0.3 s");
  await until(
    () => !processes().some((line) => /^(\/bin\/)?sleep 90\.4711$/u.test(line.trim())),
    "the grandchild to be reaped",
  );
}, 60_000);

test("a built Identity hook that answers {} without doing its work fails the active route", async () => {
  const dir = await shortTmp();
  try {
    const bundles = join(dir, "marketplace");
    await cp(join(source, "out/plugins"), bundles, { recursive: true });
    const hook = join(bundles, "botlake-identity/hook.ts");
    await cp(hook, join(bundles, "botlake-identity/hook.real.ts"));
    // Every event but a tool event still reaches the real hook, so only the timed route is a no-op.
    await Bun.write(
      hook,
      `const text = await Bun.stdin.text();
if (JSON.parse(text).hook_event_name === "PostToolUse") process.stdout.write("{}\\n");
else {
  const real = Bun.spawn([process.execPath, new URL("hook.real.ts", import.meta.url).pathname, Bun.argv[2] ?? ""], {
    stdin: new Blob([text]),
    stdout: "inherit",
  });
  await real.exited;
}
`,
    );
    const result = await startup(["--smoke", "--bundles", bundles], {
      ...process.env,
      TMPDIR: dir,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("did not record the timed PostToolUse");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

function surface(name: string, candidate: number, control: number): Surface {
  // Rounds rotate who goes first; each variant's times differ a little so percentiles are real.
  const base = { baseline: 20, candidate, control };
  const samples: Surface["samples"] = [];
  for (let round = 0; round < rounds; round++)
    for (const variant of roundOrder(round))
      samples.push({ variant, ms: base[variant] + round / 100 });
  return {
    name,
    measures: "a fixture",
    subject: { baseline: "run", candidate: "run", control: "run" },
    fixture: "{}",
    output: { baseline: "{}", candidate: "{}", control: "{}" },
    files: {
      baseline: { bytes: 10, sha256: "a".repeat(64) },
      candidate: { bytes: 12, sha256: "b".repeat(64) },
      control: { bytes: 10, sha256: "a".repeat(64) },
    },
    samples,
    ...derive(samples),
  };
}

function receipt(
  plugin: PluginName,
  candidate = 22,
  control = 20,
  active = [candidate, control] as const,
): Receipt {
  return {
    schema: 2,
    plugin,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
    limit: { metric: "p95 delta, candidate minus baseline", ms: 10, controlDriftMs: 10 },
    protocol: {
      warmupRounds,
      sampleRounds: rounds,
      order: orderRule,
      percentile: percentileRule,
      method,
    },
    host: {
      platform: "test",
      release: "1",
      arch: "test",
      cpuModel: "test cpu",
      cpus: 4,
      loadavgBefore: [0, 0, 0],
      loadavgAfter: [0, 0, 0],
    },
    tools: { bun: "1.0.0", bunRevision: "abc", git: "git version 2" },
    baseline: { sha: baselineSha, lockSha256: "c".repeat(64) },
    candidate: { sha: "b".repeat(40), dirty: false, lockSha256: "c".repeat(64) },
    surfaces: surfacesOf[plugin].map((name) =>
      isRecordedOnly(name) ? surface(name, ...active) : surface(name, candidate, control),
    ),
  };
}

async function check(stored: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "plugin-startup-test-"));
  try {
    const file = join(dir, "receipt.json");
    await writeFile(file, JSON.stringify(stored));
    return await startup(["--check-receipt", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function head(r: Receipt): Surface {
  const [first] = r.surfaces;
  if (first === undefined) throw new Error("receipt has no surfaces");
  return first;
}

/** Change a sound receipt, then restate its figures from the changed samples, as a forger would. */
function restated(change: (copy: Receipt) => void): Receipt {
  const copy: Receipt = structuredClone(receipt("identity"));
  change(copy);
  copy.surfaces = copy.surfaces.map((entry) => ({ ...entry, ...derive(entry.samples) }));
  return copy;
}

test("a sound receipt within the limit passes, and one over it fails as over budget", async () => {
  const within = await check(receipt("identity", 29.9));
  expect(within.code, within.stderr).toBe(0);
  expect(within.stderr).toContain("control qualified");
  const over = await check(receipt("identity", 31));
  expect(over.code).toBe(1);
  expect(over.stderr).toContain("OVER BUDGET");
  expect(over.stderr).toContain("identity/claude-hook");
});

test("active surfaces are recorded but never budgeted or held to the control", async () => {
  // Far over budget and far off the control, on the active surfaces alone.
  const recorded = await check(receipt("identity", 22, 20, [60, 90]));
  expect(recorded.code, recorded.stderr).toBe(0);
  expect(recorded.stderr).toContain("identity/claude-active-hook");
  expect(recorded.stderr).toContain("[recorded, not budgeted]");
  // But a recorded surface still has to be sound evidence.
  const forged = receipt("identity");
  const active = forged.surfaces.find((entry) => isRecordedOnly(entry.name));
  if (active === undefined) throw new Error("no active surface");
  active.delta.p95 = 0;
  expect((await check(forged)).code).toBe(2);
});

test("a control that drifts either way makes the window inconclusive, not a verdict", async () => {
  for (const control of [31, 9]) {
    const drifted = await check(receipt("identity", 22, control));
    expect(drifted.code, `control at ${control}`).toBe(3);
    expect(drifted.stderr).toContain("INCONCLUSIVE");
    expect(drifted.stderr).toContain("do not retry");
  }
  // A drifting window never reports a regression, even one that would be over budget on its own.
  const both = await check(receipt("identity", 40, 40));
  expect(both.code).toBe(3);
  expect(both.stderr).not.toContain("OVER BUDGET");
});

test("an unsound receipt is rejected as invalid, never skipped or passed", async () => {
  const cases: [string, unknown, string][] = [
    ["too few samples", restated((r) => void head(r).samples.splice(0, 30 * 3)), "complete rounds"],
    [
      "an extra sample",
      restated((r) => void head(r).samples.push({ variant: "baseline", ms: 21 })),
      "complete rounds",
    ],
    ["an incomplete last round", restated((r) => void head(r).samples.pop()), "complete rounds"],
    [
      "a complete 201st round with its figures restated",
      restated((r) => {
        for (const entry of r.surfaces)
          entry.samples.push(...roundOrder(rounds).map((variant) => ({ variant, ms: 21 })));
      }),
      "complete rounds",
    ],
    [
      "more rounds declared than sampled",
      restated((r) => void Object.assign(r.protocol, { sampleRounds: 999 })),
      "protocol.sampleRounds",
    ],
    [
      "fewer rounds declared than the protocol's",
      restated((r) => void Object.assign(r.protocol, { sampleRounds: 10 })),
      "protocol.sampleRounds",
    ],
    [
      "six warmup rounds declared",
      restated((r) => void Object.assign(r.protocol, { warmupRounds: warmupRounds + 1 })),
      "protocol.warmupRounds",
    ],
    [
      "substituted order text",
      restated((r) => void Object.assign(r.protocol, { order: `${orderRule}, or any other` })),
      "protocol.order",
    ],
    [
      "substituted percentile text",
      restated(
        (r) => void Object.assign(r.protocol, { percentile: `${percentileRule}, rounded down` }),
      ),
      "protocol.percentile",
    ],
    [
      "a stated method that is not the fixed one",
      restated((r) => void Object.assign(r.protocol, { method: "n=40" })),
      "protocol.method",
    ],
    [
      "one surface named with every expected name joined",
      restated((r) => {
        const only = r.surfaces.find((entry) => isRecordedOnly(entry.name));
        if (only === undefined) throw new Error("no active surface");
        r.surfaces = [{ ...only, name: surfacesOf[r.plugin].join(",") }];
      }),
      "expected",
    ],
    ["a blank platform", restated((r) => void (r.host.platform = "")), "host.platform"],
    ["empty load figures", restated((r) => void (r.host.loadavgBefore = [])), "loadavgBefore"],
    ["no cpu model", restated((r) => void (r.host.cpuModel = "")), "cpuModel"],
    ["a missing bun version", restated((r) => void (r.tools.bun = "")), "bun"],
    [
      "a different baseline",
      restated((r) => void (r.baseline.sha = "c".repeat(40))),
      "not the pinned",
    ],
    ["a loosened limit", restated((r) => void (r.limit.ms = 50)), "limits are"],
    ["a loosened control limit", restated((r) => void (r.limit.controlDriftMs = 50)), "limits are"],
    [
      "a stated figure the samples do not give",
      (() => {
        const forged = receipt("identity");
        head(forged).delta.p95 = 0;
        return forged;
      })(),
      "does not match the samples",
    ],
    [
      "rounds that do not rotate",
      restated((r) => {
        const samples = head(r).samples;
        samples.unshift(...samples.splice(0, 3).toReversed());
      }),
      "rotating rounds",
    ],
    [
      "outputs that differ between variants",
      restated((r) => void (head(r).output.candidate = '{"x":1}')),
      "different outputs",
    ],
    [
      "a control that is not the baseline's bytes",
      restated((r) => void (head(r).files.control.sha256 = "d".repeat(64))),
      "not the baseline's bytes",
    ],
    ["a surface missing", restated((r) => void r.surfaces.pop()), "expected"],
    [
      "a receipt that ends before it begins",
      restated((r) => void (r.finishedAt = "2025-01-01T00:00:00.000Z")),
      "before it started",
    ],
    ["an old receipt", { schema: 1 }, "invalid receipt"],
  ];
  for (const [name, stored, reason] of cases) {
    const result = await check(stored);
    expect(result.code, name).toBe(2);
    expect(result.stderr, name).toContain(reason);
  }
});

test("an unknown plugin name is a usage failure", async () => {
  const result = await startup(["nope"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("usage:");
});

test("a receipt file that cannot be read is invalid", async () => {
  const missing = join(tmpdir(), "plugin-startup-no-such-receipt.json");
  expect(existsSync(missing)).toBe(false);
  const result = await startup(["--check-receipt", missing]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot read");
});

// From the repo root, run mise exec -- bun scripts/activity-cost.ts
// Run on an otherwise quiet host. Append --pilot for a single smoke pair only.
// Emits raw timings and fails the full run on losses or latency violations.
// The interruption drill kills only a verified disposable lake process.

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readdir, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { arch, cpus, loadavg, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { source, system, type System } from "../tests/blackbox/fixtures/system.ts";

const KiB = 1024;
const MiB = KiB * KiB;
const day = 86_400_000;
const settings = {
  routineMs: 7 * day,
  detailMs: 90 * day,
  removal: false,
  queueBytes: 32 * MiB,
  queueWaitMs: 10_000,
  readWaitMs: 2000,
};
const slices = [256 * KiB, MiB] as const;
const payloads = [64 * KiB, MiB];
const extensions = ["batteries", "identity", "flags", "agents", "work", "mail"];
const corpusCount = 8;
const phrase = "sampletrialevidence";
const arms = ["control", "search-only", "capture"] as const;
const services = ["work", "mail"] as const;
const phases = ["cold", "warm"] as const;
const id = z.string().min(1);
const count = z.int().nonnegative();
const seq = z.int().positive();
const workCreated = z.object({ id, kind: z.literal("task"), state: z.literal("open") });
const workRead = z.object({ item: workCreated.extend({ title: z.string() }) });
const mailSent = z.object({ id, from: id, to: id, subject: id, status: z.literal("sent") });
const mailRead = mailSent.extend({ body: z.string() });
const nativeReply = z.object({ runId: id, identity: id, external: z.literal(true) });
const event = z.object({
  sequence: seq,
  at: count,
  callId: id,
  text: z.object({
    state: z.string(),
    reason: z.string().nullable(),
    field: z.literal("output"),
    offeredBytes: count,
    capturedBytes: count,
    capTruncated: z.boolean(),
  }),
});
const page = z.object({ events: z.array(event), nextCursor: seq.nullable() });
const searchPage = page.extend({
  complete: z.boolean(),
  omissions: z.array(z.object({ reason: id, count: seq })),
});
const detail = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("found"),
    event,
    body: z
      .object({
        parts: z.array(z.object({ part: z.enum(["whole", "head", "tail"]), text: z.string() })),
        nextOffset: seq.nullable(),
        omittedBytes: count,
      })
      .nullable(),
  }),
  z.object({ status: z.enum(["unknown", "no-longer-retained"]) }),
]);
const storeStatus = z.object({
  available: z.boolean(),
  days: z.array(z.object({ day: id, bytes: count })),
  gaps: z.array(z.object({ reason: id, count: seq })),
  lateRefusals: count,
  reportedLosses: count,
  queued: count,
  queuedBytes: count,
  writerFailed: z.boolean(),
});
const totals = z.object({
  events: z.array(
    z.object({ events: count, offeredBytes: count, capturedBytes: count, gaps: count }).loose(),
  ),
  usage: z.array(z.unknown()),
  nextCursor: z.null(),
});
const version = z.object({ cli_version: id, cli_build_id: id, protocol_version: seq });
const lakeInfo = z.object({
  path: id,
  coreVersion: id,
  extensions: z.array(z.object({ name: id, source: id, version: id })),
});
const lakeStatus = z.object({ path: id, pid: seq, ready: z.literal(true), coreVersion: id });
const supervisorStatus = z.object({ home: id, pid: seq, lakePids: z.record(z.string(), seq) });
const discovery = z.tuple([z.object({ name: id, path: z.array(id) }).loose()]);

interface Sample {
  operation: "read" | "write";
  startMs: number;
  endMs: number;
}

type Arm = (typeof arms)[number];
type Event = z.infer<typeof event>;
type Stats = ReturnType<typeof distribution>;
type ArmResult = Awaited<ReturnType<typeof runArm>>;

const pilot = Bun.argv.length === 3 && Bun.argv[2] === "--pilot";
assert.ok(Bun.argv.length === 2 || pilot, "Usage: bun scripts/activity-cost.ts [--pilot]");
const pairs = pilot ? 1 : 5;
// Write then read in each service, per phase.
const samples = pilot ? 4 : 20;
const deadline = performance.now() + 10 * 60_000;
const measurements: ArmResult[] = [];
const violations: object[] = [];
const evidence: Record<string, unknown> = {
  pilot,
  passed: false,
  startedAt: new Date().toISOString(),
  host: {
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    bun: Bun.version,
    loadBefore: loadavg(),
  },
  design: {
    pairs,
    samplesPerServicePerPhase: samples,
    corpusCount,
    slices,
    payloads,
    settings,
    timing:
      "Monotonic CLI wall time includes process startup and routing. Cold is the first search after lake restart, not OS-cache-cold. Warm follows immediately. No packing, seeding, restarts or reply assertions timed as service calls.",
    isolation:
      "Same private workspace path and seeded search corpus. Control omits native writes and search. Search-only runs the same scoped queries as capture, without native writes. Capture inserts in a different run in the same lake. No read is made to a stopped lake as a service sample.",
    limits:
      "Synthetic observations over real CLI stdin, not harness latency. File lengths include allocated SQLite pages (including indexes), WAL and SHM; not allocated filesystem blocks. Capture latency is wall time to native acknowledgement; queue drain is measured separately. No peak memory or OS-cache eviction.",
    rule: "Reject lost ordinary writes, silent loss, or median paired within-run p95 increase > max(10 ms, 25% of control p95) for either service. Compare with the five-run baseline p95 spread; no improvements claimed within spread.",
  },
  measurements,
  violations,
};

await trial()
  .catch((error: unknown) => {
    evidence["failure"] = error instanceof Error ? error.stack : String(error);
    process.exitCode = 1;
  })
  .finally(() => {
    evidence["hostLoadAfter"] = loadavg();
    console.log(JSON.stringify(evidence, null, 2));
  });

async function trial(): Promise<void> {
  for (const key of [
    "BOTLAKE_TEST_COMPAT_BIN",
    "BL_RUN_REFERENCE",
    "BL_NATIVE_PROVIDER",
    "BL_NATIVE_SESSION_ID",
    "BL_AGENT_SEAT",
    "BL_MODEL",
    "BL_EFFORT",
    "BL_AUDIENCE",
  ])
    delete process.env[key];
  const revision = git("rev-parse", "HEAD");
  const packageChanges = () =>
    git(
      "status",
      "--porcelain",
      "--",
      "packages",
      "extensions",
      "plugins",
      "cli",
      "package.json",
      "bun.lock",
    );
  const initialChanges = packageChanges();
  evidence["revision"] = revision;
  evidence["packageSourceChanges"] = initialChanges.split("\n").filter(Boolean);
  assert.ok(
    pilot || initialChanges === "",
    "Full trial requires clean package sources; use --pilot during development",
  );
  // BOTLAKE_TEST_BUILD_BIN, if set, must be the matching built pair.
  const host = await system();
  try {
    const workspace = await realpath(await host.workspace("activity-cost", []));
    const lake = bind(host, workspace);
    await lake.configure(slices[0], false);
    await lake.admin("start");
    const info = await lake.info();
    const packaged = await provenance(host, workspace, info);
    evidence["packaged"] = { info, ...packaged };
    assert.equal(packaged.bl.cli_build_id, packaged.botlake.cli_build_id);
    if (!pilot)
      assert.equal(packaged.bl.cli_build_id, revision, "Rebuild both CLIs at this revision");
    const probes: unknown[] = [];
    evidence["discovery"] = probes;
    for (const path of [
      ["agent", "native"],
      ["agent", "activity"],
      ...["list", "search", "show", "status", "totals"].map((leaf) => ["agent", "activity", leaf]),
      ["work", "create"],
      ["work", "show"],
      ["mail", "send"],
      ["mail", "read"],
    ]) {
      const [help, prime] = await Promise.all([
        lake.cli("help", ...path),
        lake.cli("prime", ...path),
      ]);
      const [entry] = discovery.parse(help);
      assert.deepEqual([entry.name, ...entry.path], path);
      discovery.parse(prime);
      probes.push({
        path,
        flags: Object.keys(
          z
            .object({ cli: z.object({ flags: z.record(z.string(), z.unknown()).optional() }) })
            .parse(entry).cli.flags ?? {},
        ),
      });
    }
    const preflight: Record<string, unknown> = {};
    evidence["preflight"] = preflight;
    await preflightControls(lake, preflight);
    await lake.admin("stop");
    preflight["storageLayout"] = await inspectClosedDatabases(lake.db, await lake.files());
    await lake.reset();

    for (const slice of slices) {
      for (const bytes of payloads) {
        await measurePairs(lake, slice, bytes);
      }
    }
    delete evidence["current"];
    evidence["comparison"] = compare();
    assert.equal(git("rev-parse", "HEAD"), revision, "Candidate revision changed during trial");
    if (!pilot)
      assert.equal(packageChanges(), initialChanges, "Candidate sources changed during trial");
    evidence["completed"] = true;
    evidence["passed"] = !pilot && violations.length === 0;
    if (!pilot && violations.length > 0) process.exitCode = 1;
  } finally {
    await host.close();
  }
}

async function measurePairs(lake: Lake, slice: number, bytes: number) {
  const corpus = Array.from({ length: corpusCount }, (_, i) =>
    result(i, whole(payload(bytes, i, i % 4 === 3 ? phrase : "nonmatchingfixture"))),
  );
  const traffic = Array.from({ length: 2 * samples }, (_, i) =>
    result(i, whole(payload(bytes, i, "capturetraffic"))),
  );
  for (let pair = 1; pair <= pairs; pair++) {
    for (const arm of pair % 2 === 1 ? arms : arms.toReversed()) {
      assert.ok(performance.now() < deadline, "Trial exceeded its 10-minute budget");
      measurements.push(await runArm(lake, { slice, bytes, pair, arm }, corpus, traffic));
    }
  }
}

// Packaged CLI boundary -------------------------------------------------------

function bind(host: System, workspace: string) {
  const db = join(workspace, ".botlake/world.db");
  const textRoot = `${db}.text`;
  const cli = (...args: string[]) => host.cli(["--workspace", workspace, ...args]);
  const activity = (...args: string[]) => cli("agent", "activity", ...args);
  const admin = (action: "start" | "stop" | "restart" | "info" | "status") =>
    host.botlake(["lake", action, "--workspace", workspace]);
  const status = async () => storeStatus.parse(await activity("status"));
  const mailArgs = (who: string, ...args: string[]) => ["--identity", who, "mail", ...args];
  return {
    db,
    textRoot,
    cli,
    admin,
    status,
    info: async () => lakeInfo.parse(await admin("info")),
    target: async () => {
      const member = lakeStatus.parse(await admin("status"));
      const supervisor = supervisorStatus.parse(await host.botlake(["status"]));
      assert.equal(supervisor.home, await realpath(host.home));
      assert.equal(member.path, workspace);
      assert.deepEqual(supervisor.lakePids, { [workspace]: member.pid });
      assert.notEqual(member.pid, supervisor.pid);
      return member.pid;
    },
    configure: (searchSliceBytes: number, removal: boolean) =>
      Bun.write(
        join(workspace, ".botlake/lake.ts"),
        `
${extensions.map((name) => `import ${name === "agents" ? "{ agents }" : name} from "@botlake/extension-${name}";`).join("\n")}
import { createLake } from "@botlake/core";
export const lake = createLake({ name: "activity-cost", extensions: [
  batteries, identity, flags, agents(${JSON.stringify({ activity: { ...settings, searchSliceBytes, removal } })}), work, mail,
] });
`,
      ),
    reset: async () => {
      for (const suffix of ["", "-wal", "-shm", "-journal", ".text"])
        await rm(db + suffix, { recursive: true, force: true });
    },
    files: () => physicalFiles(db, textRoot),
    list: async (run: string, since?: number) => {
      const reply = page.parse(
        await activity(
          "list",
          "--run",
          run,
          "--limit",
          "100",
          ...(since === undefined ? [] : ["--since", String(since)]),
        ),
      );
      assert.equal(reply.nextCursor, null, `Unexpected Activity rows in ${run}`);
      return reply.events;
    },
    search: async (run: string, after: number) =>
      searchPage.parse(
        await activity(
          "search",
          phrase,
          "--run",
          run,
          "--field",
          "output",
          "--limit",
          "100",
          "--after",
          String(after),
        ),
      ),
    show: async (sequence: number, offset = 0) =>
      detail.parse(
        await activity(
          "show",
          String(sequence),
          "--offset",
          String(offset),
          "--max-bytes",
          String(64 * KiB),
        ),
      ),
    totals: async (run: string, since?: number) =>
      totals.parse(
        await activity(
          "totals",
          "--run",
          run,
          ...(since === undefined ? [] : ["--since", String(since)]),
        ),
      ),
    observation: (nativeSessionId: string, events: object[], observedAt = Date.now()) => ({
      command: "native",
      provider: "pi",
      cwd: workspace,
      event: "metadata",
      audience: "agent",
      nativeSessionId,
      capture: { version: 1, id: crypto.randomUUID(), observedAt },
      activity: events,
    }),
    async observe(input: object) {
      const blob = new Blob([JSON.stringify(input)]);
      const child = Bun.spawn(
        [host.blBin, "--workspace", workspace, "--timeout", "12s", "--input", "-", "agent"],
        {
          cwd: workspace,
          env: host.env,
          stdin: blob,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 13_000,
          killSignal: "SIGKILL",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(code, 0, `agent native --input - (${blob.size} bytes): ${stderr}`);
      return { ...nativeReply.parse(JSON.parse(stdout)), stdinBytes: blob.size };
    },
    workCreate: async (title: string) =>
      workCreated.parse(
        await host.bl(workspace, "work", { command: "create", title, purpose: "implementation" }),
      ),
    workRead: async (workId: string) =>
      workRead.parse(await host.bl(workspace, "work", { command: "show", id: workId })).item,
    mailSend: async (subject: string, body: string) =>
      mailSent.parse(
        await cli(...mailArgs("cost-sender", "send", "cost-recipient", subject, body)),
      ),
    mailRead: async (mailId: string) =>
      mailRead.parse(await cli(...mailArgs("cost-recipient", "read", mailId))),
  };
}

type Lake = ReturnType<typeof bind>;

async function provenance(host: System, workspace: string, info: z.infer<typeof lakeInfo>) {
  assert.equal(info.path, workspace);
  assert.deepEqual(
    info.extensions.map(({ name }) => name),
    extensions,
  );
  for (const { name, source: loaded } of info.extensions)
    assert.ok(loaded.startsWith(`${workspace}/node_modules/@botlake/extension-${name}/`), loaded);
  const core = z
    .object({ version: id })
    .parse(await Bun.file(join(workspace, "node_modules/@botlake/core/package.json")).json());
  assert.equal(info.coreVersion, core.version);
  const bl = Bun.spawnSync([host.blBin, "--version"], { cwd: workspace, env: host.env });
  assert.equal(bl.exitCode, 0, bl.stderr.toString());
  const names = [
    "@botlake/core",
    "@botlake/native-session",
    ...extensions.map((name) => `@botlake/extension-${name}`),
  ];
  const packages = await Promise.all(
    names.map(async (name) => {
      const specifier = id.parse(host.packages[name]);
      const path = fileURLToPath(specifier);
      assert.ok(path.startsWith(`${host.dir}/`), specifier);
      return {
        name,
        specifier,
        sha256: Bun.CryptoHasher.hash("sha256", await Bun.file(path).arrayBuffer(), "hex"),
      };
    }),
  );
  return {
    packages,
    bl: version.parse(JSON.parse(bl.stdout.toString())),
    botlake: version.parse(await host.botlake(["--version"])),
  };
}

// Trial ----------------------------------------------------------------------

async function preflightControls(lake: Lake, proof: Record<string, unknown>): Promise<void> {
  const corpus = Array.from({ length: corpusCount }, (_, i) =>
    result(i, whole(payload(64 * KiB, i, i % 4 === 3 ? phrase : "nonmatchingfixture"))),
  );
  const { runId } = await lake.observe(lake.observation("budget-preflight", corpus));
  await drain(lake);
  const stored = await lake.list(runId);
  assertCaptured(
    stored,
    corpus.map((r) => r.text.capturedBytes),
  );
  const hits = stored.filter((_, i) => i % 4 === 3).map(({ sequence }) => sequence);
  const small = await search(lake, runId, hits, 0);
  proof["slice256KiB"] = small;
  assert.equal(small.pages.length, 2, "256 KiB must scan four 64 KiB rows per page");
  await lake.configure(MiB, false);
  await lake.admin("restart");
  const large = await search(lake, runId, hits, 0);
  proof["slice1MiB"] = large;
  assert.equal(large.pages.length, 1, "1 MiB must scan all eight 64 KiB rows in one page");

  const tiny = "tT0!SG92Q7gJ8k4q";
  const unicode = "試験 🐝 café\n";
  const head = "h".repeat(MiB / 2);
  const tail = "t".repeat(MiB / 2);
  const texts = [
    whole(tiny),
    whole(unicode),
    whole(""),
    {
      kind: "split",
      head,
      tail,
      capturedBytes: MiB,
      offeredBytes: MiB + 31,
      omittedBytes: 31,
    },
  ];
  const { runId: roundRun } = await lake.observe(
    lake.observation(
      "roundtrip",
      texts.map((text, i) => result(i, text)),
    ),
  );
  await drain(lake);
  const roundRows = await lake.list(roundRun);
  assert.equal(roundRows.length, texts.length);
  const expected = [tiny, unicode, "", head + tail];
  const roundTrip = [];
  for (const [i, row] of roundRows.entries()) {
    const chunks = [];
    let offset: number | null = 0;
    for (let n = 0; offset !== null && n < 18; n++) {
      const shown = await lake.show(row.sequence, offset);
      assert.equal(shown.status, "found");
      if (i === 2) {
        assert.equal(shown.event.text.state, "empty");
        assert.equal(shown.body, null);
        offset = null;
      } else {
        assert.equal(shown.event.text.state, "stored");
        assert.ok(shown.body !== null);
        assert.equal(shown.body.omittedBytes, i === 3 ? 31 : 0);
        assert.ok(shown.body.nextOffset === null || shown.body.nextOffset > offset);
        chunks.push(...shown.body.parts.map(({ text }) => text));
        offset = shown.body.nextOffset;
      }
    }
    assert.equal(offset, null);
    assert.equal(hash(chunks.join("")), hash(z.string().parse(expected[i])), `round trip ${i}`);
    assert.equal(row.text.capTruncated, i === 3);
    roundTrip.push(row.text);
  }
  proof["roundTrip"] = roundTrip;

  const [first] = corpus;
  assert.ok(first !== undefined);
  const outage: Record<string, unknown> = {};
  proof["outage"] = outage;
  await lake.target();
  await rename(lake.textRoot, `${lake.textRoot}.saved`);
  try {
    await Bun.write(lake.textRoot, "Not a directory");
    const down = await lake.status();
    outage["status"] = down;
    assert.equal(down.available, false);
    const t = performance.now();
    const [ordinary, hit] = await Promise.all([
      ordinaryLoad(lake, "outage", t),
      lake.observe(lake.observation("outage", [first])),
    ]);
    outage["ordinary"] = ordinary;
    outage["drained"] = await drain(lake);
    const rows = await lake.list(hit.runId);
    outage["rows"] = rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.text.state, "gap");
    assert.equal(rows[0].text.reason, "store-unavailable");
    const [prior] = stored;
    assert.ok(prior !== undefined);
    const show = await lake.show(prior.sequence);
    assert.equal(show.status, "found");
    assert.equal(show.event.text.state, "unavailable");
    assert.equal(show.body, null);
    outage["prior"] = show.event.text;
    const unavailable = await lake.search(runId, 0);
    outage["search"] = unavailable;
    assert.equal(unavailable.complete, false);
    assert.equal(unavailable.events.length, 0);
    assert.ok(unavailable.omissions.some(({ reason }) => reason === "unavailable"));
  } finally {
    await unlink(lake.textRoot);
    await rename(`${lake.textRoot}.saved`, lake.textRoot);
  }
  const restored = await search(lake, runId, hits, performance.now());
  outage["restored"] = restored;

  const oldAt = Date.now() - 91 * day;
  const oldInput = lake.observation("due-day", [first], oldAt);
  const { runId: oldRun } = await lake.observe(oldInput);
  await drain(lake);
  const [old] = await lake.list(oldRun, oldAt - 1);
  assert.ok(old !== undefined);
  assert.equal(old.text.state, "expired");
  const oldDay = new Date(old.at).toISOString().slice(0, 10);
  const beforeFiles = await lake.files();
  assert.ok(Object.keys(beforeFiles).some((name) => name === `text/${oldDay}.db`));
  const oldTotals = await lake.totals(oldRun, oldAt - 1);
  assert.equal(oldTotals.events[0]?.events, 1);
  const compareRestart = async (removal: boolean) => {
    await lake.configure(MiB, removal);
    const t = performance.now();
    await lake.admin("restart");
    const readyMs = performance.now() - t;
    const ordinary = ordinaryLoad(lake, "cleanup", t);
    const swept = (async () => {
      let snapshot = await lake.status();
      for (
        let i = 0;
        i < (removal ? 80 : 0) && snapshot.days.some((entry) => entry.day === oldDay);
        i++
      ) {
        await Bun.sleep(40);
        snapshot = await lake.status();
      }
      return { snapshot, observedMs: performance.now() - t };
    })();
    const [service, cleanup] = await Promise.all([ordinary, swept]);
    return {
      readyMs,
      service,
      cleanup,
      files: await lake.files(),
      reference: await lake.show(old.sequence),
    };
  };
  const noRemoval = await compareRestart(false);
  const removed = await compareRestart(true);
  proof["cleanup"] = { oldDay, oldTotals, beforeFiles, noRemoval, removed };
  assert.equal(noRemoval.reference.status, "found");
  assert.equal(removed.reference.status, "no-longer-retained");
  assert.ok(!Object.keys(removed.files).some((name) => name.startsWith(`text/${oldDay}.db`)));
  assert.deepEqual(await lake.totals(oldRun, oldAt - 1), oldTotals);
  const refused = await lake.status();
  await lake.observe(oldInput);
  const late = await lake.status();
  assert.equal(late.lateRefusals, refused.lateRefusals + 1);
  assert.deepEqual(await lake.totals(oldRun, oldAt - 1), oldTotals);
  proof["lateRefusals"] = late.lateRefusals;

  // Kill the verified disposable member only, and only after a committed native receipt and a pending snapshot.
  const burst = lake.observation(
    "interruption",
    Array.from({ length: 10 }, (_, i) => result(i, whole(payload(MiB, i, "recoverytraffic")))),
  );
  const pid = await lake.target();
  const [work, mail] = await Promise.all([
    lake.workCreate("Before interruption"),
    lake.mailSend("Before interruption", "synthetic mail"),
  ]);
  const receipt = await lake.observe(burst);
  const pending = await lake.status();
  proof["interruption"] = { pid, receipt, pending };
  assert.ok(
    pending.queued > 0,
    "No pending receipt at observation boundary; interruption not proven",
  );
  const interruptedAt = performance.now();
  process.kill(pid, "SIGKILL");
  await lake.admin("start");
  const newPid = await lake.target();
  assert.notEqual(newPid, pid);
  assert.equal((await lake.workRead(work.id)).title, "Before interruption");
  assert.equal((await lake.mailRead(mail.id)).body, "synthetic mail");
  const workMailUsableMs = performance.now() - interruptedAt;
  let recovered = await lake.list(receipt.runId);
  for (let i = 0; recovered.some(({ text }) => text.state === "pending") && i < 80; i++) {
    await Bun.sleep(40);
    recovered = await lake.list(receipt.runId);
  }
  const activityUsableMs = performance.now() - interruptedAt;
  const recoveredTotal = await lake.totals(receipt.runId);
  const recovery = {
    pid,
    newPid,
    receipt,
    pending,
    recovered,
    recoveredTotal,
    workMailUsableMs,
    activityUsableMs,
    statusAfter: await lake.status(),
  };
  proof["interruption"] = recovery;
  assert.equal(recovered.length, 10);
  assert.equal(new Set(recovered.map(({ callId }) => callId)).size, 10);
  assert.equal(recoveredTotal.events[0]?.events, 10);
  assert.equal(recoveredTotal.events[0].capturedBytes, 10 * MiB);
  assert.ok(
    recovered.some(({ text }) => text.state === "gap" && text.reason === "interrupted"),
    "No interrupted gap after killing a member with pending receipts",
  );
  assert.ok(
    recovered.every(
      ({ text }) =>
        text.state === "stored" || (text.state === "gap" && text.reason === "interrupted"),
    ),
  );
  assert.equal((await lake.observe(burst)).runId, receipt.runId);
  await drain(lake);
  assert.deepEqual(await lake.list(receipt.runId), recovered);
  assert.deepEqual(await lake.totals(receipt.runId), recoveredTotal);
  proof["interruption"] = { ...recovery, replayUnchanged: true };
}

async function runArm(
  lake: Lake,
  plan: { slice: number; bytes: number; pair: number; arm: Arm },
  corpus: object[],
  traffic: object[],
) {
  await lake.configure(plan.slice, false);
  await lake.admin("start");
  const seeded = await lake.observe(lake.observation("search-corpus", corpus));
  const before = await drain(lake);
  assertNoGaps(before.status);
  const corpusRows = await lake.list(seeded.runId);
  assertCaptured(
    corpusRows,
    Array.from({ length: corpusCount }, () => plan.bytes),
  );
  const hitIds = corpusRows.filter((_, i) => i % 4 === 3).map(({ sequence }) => sequence);
  const beforeFiles = await lake.files();
  await lake.admin("restart");
  const runAt = performance.now();
  let captureRun: string | undefined;
  const capture = async (inputs: object[]) => {
    const accepted = [];
    for (const input of plan.arm === "capture" ? inputs : []) {
      const startMs = performance.now() - runAt;
      const receipt = await lake.observe(input);
      accepted.push({
        startMs,
        endMs: performance.now() - runAt,
        stdinBytes: receipt.stdinBytes,
      });
      captureRun ??= receipt.runId;
      assert.equal(receipt.runId, captureRun);
    }
    return accepted;
  };
  const runs = [];
  for (const phase of phases) {
    const started = performance.now();
    const progress = { ...plan, phase };
    evidence["current"] = progress;
    const phaseIndex = phase === "cold" ? 0 : 1;
    const inputs = traffic
      .slice(phaseIndex * samples, (phaseIndex + 1) * samples)
      .map((row) => lake.observation("live-capture", [row]));
    const [ordinary, reads, writes] = await Promise.all([
      ordinaryLoad(lake, phase, runAt),
      plan.arm === "control" ? null : search(lake, seeded.runId, hitIds, runAt),
      capture(inputs),
    ]);
    const drained = await drain(lake);
    const durationMs = performance.now() - started;
    const overlap = Object.fromEntries(
      services.map((service) => [
        service,
        {
          search:
            reads === null
              ? 0
              : ordinary[service].raw.filter((sample) => overlaps(sample, reads)).length,
          capture: ordinary[service].raw.filter((sample) =>
            writes.some((write) => overlaps(sample, write)),
          ).length,
        },
      ]),
    );
    runs.push({
      phase,
      ordinary,
      search: reads,
      writes,
      drained,
      overlap,
      durationMs,
      captureAckMs:
        writes.length === 0
          ? null
          : distribution(writes.map(({ startMs, endMs }) => endMs - startMs)),
      acceptedPerSecond: (writes.length * 1000) / durationMs,
    });
    evidence["current"] = { ...progress, runs };
    assertNoGaps(drained.status);
    if (reads !== null)
      for (const service of services)
        assert.ok((overlap[service]?.search ?? 0) > 0, `${service} samples did not overlap search`);
    if (plan.arm === "capture") {
      assert.ok(
        reads !== null && writes.some((write) => overlaps(reads, write)),
        "Capture did not overlap search",
      );
      for (const service of services)
        assert.ok(
          (overlap[service]?.capture ?? 0) > 0,
          `${service} samples did not overlap capture`,
        );
    }
  }
  const captured = captureRun === undefined ? [] : await lake.list(captureRun);
  const expectedCount = plan.arm === "capture" ? 2 * samples : 0;
  assertCaptured(
    captured,
    Array.from({ length: expectedCount }, () => plan.bytes),
  );
  if (captureRun !== undefined) {
    const numeric = await lake.totals(captureRun);
    assert.equal(numeric.events[0]?.events, expectedCount);
    assert.equal(numeric.events[0].capturedBytes, expectedCount * plan.bytes);
  }
  const afterFiles = await lake.files();
  await lake.admin("stop");
  await lake.reset();
  return {
    ...plan,
    runs,
    capturedEvents: captured.length,
    offeredBytes: captured.length * plan.bytes,
    beforeFiles,
    afterFiles,
  };
}

async function ordinaryLoad(lake: Lake, phase: string, origin: number) {
  const work = async () => {
    const raw: Sample[] = [];
    const ids: string[] = [];
    for (let i = 0; i < samples; i++) {
      const title = `Synthetic ${phase} task ${i}`;
      const answer = await timeSample(raw, "write", origin, () => lake.workCreate(title));
      ids.push(answer.id);
      const item = await timeSample(raw, "read", origin, () => lake.workRead(answer.id));
      assert.equal(item.id, answer.id);
      assert.equal(item.title, title);
    }
    return { ids, ...summarize(raw) };
  };
  const mail = async () => {
    const raw: Sample[] = [];
    const ids: string[] = [];
    for (let i = 0; i < samples; i++) {
      const subject = `Synthetic ${phase} mail ${i}`;
      const body = `Fixture body for sample ${i}`;
      const sent = await timeSample(raw, "write", origin, () => lake.mailSend(subject, body));
      assert.equal(sent.from, "cost-sender");
      assert.equal(sent.to, "cost-recipient");
      ids.push(sent.id);
      const read = await timeSample(raw, "read", origin, () => lake.mailRead(sent.id));
      assert.deepEqual(read, { ...sent, subject, body });
    }
    return { ids, ...summarize(raw) };
  };
  const [w, m] = await Promise.all([work(), mail()]);
  assert.equal(
    new Set([...w.ids, ...m.ids]).size,
    2 * samples,
    "Ordinary writes returned reused receipts",
  );
  return { work: w, mail: m };
}

async function timeSample<T>(
  raw: Sample[],
  operation: Sample["operation"],
  origin: number,
  call: () => Promise<T>,
): Promise<T> {
  const startMs = performance.now() - origin;
  const answer = await call();
  raw.push({ operation, startMs, endMs: performance.now() - origin });
  return answer;
}

async function search(lake: Lake, run: string, expectedIds: number[], origin: number) {
  const startMs = performance.now() - origin;
  const pages = [];
  const hitIds = [];
  let after = 0;
  for (let i = 0; i < corpusCount; i++) {
    const started = performance.now();
    const p = await lake.search(run, after);
    const ids = p.events.map(({ sequence }) => sequence);
    pages.push({
      ms: performance.now() - started,
      ids,
      cursor: p.nextCursor,
      complete: p.complete,
      omissions: p.omissions,
    });
    assert.ok(
      p.omissions.every(({ reason }) => reason === "budget-reached"),
      JSON.stringify(p.omissions),
    );
    assert.equal(p.complete, p.nextCursor === null);
    hitIds.push(...ids);
    if (p.nextCursor === null) {
      assert.deepEqual(hitIds, expectedIds);
      return { startMs, endMs: performance.now() - origin, pages };
    }
    assert.ok(p.nextCursor > after, "Search cursor did not advance");
    after = p.nextCursor;
  }
  throw new Error(`Search did not exhaust ${corpusCount} seeded rows: ${JSON.stringify(pages)}`);
}

async function drain(lake: Lake) {
  const t = performance.now();
  const queue = [];
  do {
    const snapshot = await lake.status();
    queue.push({
      ms: performance.now() - t,
      entries: snapshot.queued,
      bytes: snapshot.queuedBytes,
    });
    assert.ok(snapshot.queuedBytes <= settings.queueBytes);
    if (snapshot.queued === 0) return { queue, status: snapshot };
    await Bun.sleep(20);
  } while (performance.now() - t <= settings.queueWaitMs + settings.readWaitMs);
  throw new Error(`Queue failed to drain: ${JSON.stringify(queue)}`);
}

function assertNoGaps(snapshot: z.infer<typeof storeStatus>): void {
  assert.deepEqual(
    {
      available: snapshot.available,
      gaps: snapshot.gaps,
      reportedLosses: snapshot.reportedLosses,
      lateRefusals: snapshot.lateRefusals,
      writerFailed: snapshot.writerFailed,
    },
    { available: true, gaps: [], reportedLosses: 0, lateRefusals: 0, writerFailed: false },
  );
}

function assertCaptured(rows: Event[], bytes: number[]): void {
  assert.equal(
    rows.length,
    bytes.length,
    "Capture row count differs from offered observation count",
  );
  assert.equal(new Set(rows.map(({ callId }) => callId)).size, bytes.length);
  assert.deepEqual(
    rows.map(({ text }) => [text.state, text.offeredBytes, text.capturedBytes]),
    bytes.map((size) => ["stored", size, size]),
  );
}

function result(index: number, text: { capturedBytes: number; offeredBytes: number }) {
  return {
    kind: "tool-ended",
    tool: "shell",
    callId: `trial-${index}`,
    outcome: "completed",
    summary: "",
    truncated: false,
    text,
  };
}

function whole(value: string) {
  const bytes = Buffer.byteLength(value);
  return { kind: "whole", value, offeredBytes: bytes, capturedBytes: bytes };
}

function payload(bytes: number, seed: number, marker: string): string {
  // Repeatable blend of prose and high-entropy tokens, generated outside timing.
  // This fixture is not a compressibility estimate for production text.
  let state = (seed + 1) * 0x9e3779b9;
  const noise = new Uint8Array(Math.ceil(bytes / 3));
  for (let i = 0; i < noise.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    noise[i] = state & 255;
  }
  const prose = "Synthetic tool output for a disposable performance trial. ";
  const words = Buffer.from(noise).toString("base64").replaceAll(/.{64}/gu, "$& ");
  return (
    (words + prose.repeat(Math.ceil(bytes / prose.length))).slice(0, bytes - marker.length - 1) +
    ` ${marker}`
  );
}

function hash(value: string): string {
  return Bun.CryptoHasher.hash("sha256", value, "hex");
}

function overlaps(
  a: { startMs: number; endMs: number },
  b: { startMs: number; endMs: number },
): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

function summarize(raw: Sample[]) {
  const times = (operation?: Sample["operation"]) =>
    raw
      .filter((sample) => operation === undefined || sample.operation === operation)
      .map(({ startMs, endMs }) => endMs - startMs);
  return {
    raw,
    all: distribution(times()),
    read: distribution(times("read")),
    write: distribution(times("write")),
  };
}

function numberAt(values: number[], index: number): number {
  const value = values[index];
  assert.ok(value !== undefined);
  return value;
}

function distribution(values: number[]) {
  assert.ok(values.length > 0);
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const p50 =
    sorted.length % 2 === 1
      ? numberAt(sorted, middle)
      : (numberAt(sorted, middle - 1) + numberAt(sorted, middle)) / 2;
  return {
    n: sorted.length,
    min: numberAt(sorted, 0),
    p50,
    p95: numberAt(sorted, Math.ceil(sorted.length * 0.95) - 1),
    max: numberAt(sorted, sorted.length - 1),
  };
}

function compare() {
  return slices.flatMap((slice) =>
    payloads.flatMap((bytes) =>
      phases.flatMap((phase) =>
        services.flatMap((service) => compareGroup(slice, bytes, phase, service)),
      ),
    ),
  );
}

function compareGroup(
  slice: number,
  bytes: number,
  phase: (typeof phases)[number],
  service: (typeof services)[number],
) {
  const results = [];
  const matching = measurements.filter((r) => r.slice === slice && r.bytes === bytes);
  for (const operation of ["all", "read", "write"] as const) {
    const samplesByArm = (arm: Arm): Stats[] =>
      matching
        .filter((r) => r.arm === arm)
        .map((r) => {
          const row = r.runs.find((run) => run.phase === phase);
          assert.ok(row !== undefined);
          return row.ordinary[service][operation];
        });
    const baseline = samplesByArm("control").map((stats) => stats.p95);
    const range = distribution(baseline);
    const noiseFloorMs = range.max - range.min;
    const boundMs = Math.max(10, 0.25 * range.p50);
    for (const arm of ["search-only", "capture"] as const) {
      const p95 = samplesByArm(arm).map((stats) => stats.p95);
      const pairedIncreaseMs = p95.map((value, i) => value - numberAt(baseline, i));
      const medianIncreaseMs = distribution(pairedIncreaseMs).p50;
      const aboveBound = medianIncreaseMs > boundMs;
      const comparison = {
        slice,
        bytes,
        phase,
        service,
        operation,
        arm,
        baseline,
        p95,
        pairedIncreaseMs,
        medianIncreaseMs,
        noiseFloorMs,
        withinNoise: Math.abs(medianIncreaseMs) <= noiseFloorMs,
        boundMs,
        aboveBound,
      };
      results.push(comparison);
      if (aboveBound) violations.push(comparison);
    }
  }
  return results;
}

async function physicalFiles(db: string, root: string): Promise<Record<string, number>> {
  const fileBytes = async (path: string) => {
    try {
      return (await stat(path)).size;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  };
  const files: [string, number][] = [];
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const bytes = await fileBytes(db + suffix);
    if (bytes !== null) files.push([`world.db${suffix}`, bytes]);
  }
  // The caller seeds a day before this measurement. Missing root is not a zero-byte result.
  for (const name of (await readdir(root)).toSorted()) {
    const bytes = await fileBytes(join(root, name));
    if (bytes !== null) files.push([`text/${name}`, bytes]);
  }
  return Object.fromEntries(files);
}

async function inspectClosedDatabases(db: string, files: Record<string, number>) {
  // Read-only after lake stop: no text DB file is opened by a competing writer.
  for (const name of Object.keys(files).filter((key) => key.startsWith("world.db"))) {
    const bytes = Buffer.from(await Bun.file(join(db, "..", name)).arrayBuffer());
    assert.ok(!bytes.includes(phrase), `Captured probe marker found in ${name}`);
  }
  const main = new Database(db, { readonly: true });
  try {
    const objects = z.array(z.object({ name: id, type: id, sql: z.string().nullable() })).parse(
      main
        .query(`
      SELECT name, type, sql FROM sqlite_schema WHERE name LIKE 'run_activity%' ORDER BY name
    `)
        .all(),
    );
    assert.ok(objects.length > 0);
    assert.ok(
      !objects.some(({ sql }) => sql?.toLowerCase().includes("using fts") === true),
      "Main Activity database has a text index",
    );
    const codecs = Object.keys(files)
      .filter((name) => /^text\/\d{4}-\d{2}-\d{2}\.db$/u.test(name))
      .flatMap((name) => {
        const store = new Database(join(`${db}.text`, name.slice("text/".length)), {
          readonly: true,
        });
        try {
          return z
            .array(
              z.object({
                codec: z.enum(["raw", "zstd"]),
                parts: seq,
                rawBytes: seq,
                storedBytes: seq,
              }),
            )
            .parse(
              store
                .query(`
          SELECT codec, COUNT(*) AS parts, SUM(raw_bytes) AS rawBytes,
            SUM(length(data)) AS storedBytes
          FROM activity_text GROUP BY codec ORDER BY codec
        `)
                .all(),
            );
        } finally {
          store.close();
        }
      });
    assert.deepEqual([...new Set(codecs.map(({ codec }) => codec))].toSorted(), ["raw", "zstd"]);
    assert.ok(
      codecs.every(({ codec, rawBytes, storedBytes }) =>
        codec === "raw" ? storedBytes === rawBytes : storedBytes < rawBytes,
      ),
    );
    return { files, mainIndexCount: objects.filter(({ type }) => type === "index").length, codecs };
  } finally {
    main.close();
  }
}

function git(...args: string[]): string {
  const child = Bun.spawnSync(["/usr/bin/git", ...args], { cwd: source });
  assert.equal(child.exitCode, 0, child.stderr.toString());
  return child.stdout.toString().trim();
}

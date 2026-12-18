import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ManualClock, Runtime, type Processes } from "@botlake/core";
import { agents } from "@botlake/extension-agents";
import { configureFlags } from "@botlake/extension-flags";
import { identity } from "@botlake/extension-identity";
import { z } from "zod";

import { system } from "./fixtures/system.ts";

const identifier = z.compile(z.object({ id: z.string() }));
const nativeBinding = z.compile(z.object({ runId: z.string() }));
const peekSchema = z.compile(
  z.object({
    stream: z.object({ id: z.string(), eventCount: z.number() }),
    latestUsage: z.json(),
    estimatedCost: z
      .object({ amount: z.number(), currency: z.literal("USD"), partial: z.boolean() })
      .nullable(),
  }),
);
const pageSchema = z.compile(
  z.object({ events: z.array(z.object({ kind: z.string(), usage: z.json() })) }),
);

/** Totals as each harness prints them: cumulative for the session, not for the invocation. */
const harness = `
const { session, total, tokens, fail } = JSON.parse(await Bun.stdin.text());
const emit = (event) => console.log(JSON.stringify(event));
if (Bun.argv[2] === "claude") emit({
  session_id: session, result: "done", is_error: fail === true, total_cost_usd: total,
  usage: { input_tokens: 999, output_tokens: 999 },
  ...(tokens === undefined ? {} : { modelUsage: {
    main: { inputTokens: tokens, outputTokens: 1, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 },
    side: { inputTokens: 1, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  } }),
});
else {
  emit({ type: "thread.started", thread_id: session });
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
  emit({ type: "turn.completed", usage: { input_tokens: tokens, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 2 } });
}
`;

test("a run records one session usage row holding what its own invocation spent", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("usage", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-flags",
      "./agents.ts",
    ]);
    const child = join(workspace, "harness.ts");
    await Bun.write(child, harness);
    await Bun.write(
      join(workspace, "agents.ts"),
      `import {agents,builtinProviders} from "@botlake/extension-agents";
export default agents({providers:[
  builtinProviders.claude({command:["bun",${JSON.stringify(child)},"claude"]}),
  builtinProviders.codex({command:["bun",${JSON.stringify(child)},"codex"]}),
]});`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);

    const peek = async (id: string) =>
      peekSchema.parse(await host.cli(["--workspace", "usage", "agent", "activity", "peek", id]));
    const settle = async (input: Record<string, unknown>) => {
      const { id } = identifier.parse(await host.bl("usage", "agent", input));
      expect(
        await host.bl("usage", "await", {
          query: "agent-run-settled",
          params: { runId: id },
          minCount: 1,
          timeoutSecs: 20,
        }),
      ).toMatchObject({ reason: "satisfied" });
      return id;
    };
    const start = (seat: string, output: object) =>
      settle({ command: "start", seat, cwd: workspace, prompt: JSON.stringify(output) });
    const resume = (id: string, output: object) =>
      settle({ command: "resume", id, prompt: JSON.stringify(output) });
    const native = (event: string, id: string, usage?: object) =>
      host.bl("usage", "agent", {
        command: "native",
        provider: id.split("-")[0],
        nativeSessionId: id,
        cwd: workspace,
        event,
        ...(usage === undefined ? {} : { activity: [{ kind: "usage", usage }] }),
      });
    const report = (amount: number | null, outputTokens: number) => ({
      scope: "session",
      inputTokens: null,
      outputTokens,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      cost: amount === null ? null : { amount, currency: "USD" },
    });

    // Fresh: the envelope's totals, summed over models; its invocation-only `usage` is ignored.
    const first = await start("claude", { session: "claude-a", total: 0.25, tokens: 100 });
    const fresh = await peek(first);
    expect(fresh.latestUsage).toEqual({
      scope: "session",
      inputTokens: 101,
      outputTokens: 1,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      totalTokens: 117,
      cost: { amount: 0.25, currency: "USD" },
    });
    expect(fresh.stream.eventCount).toBe(1);

    // Resumed, including a failed invocation: only what was added.
    const second = await resume(first, { session: "claude-a", total: 0.35, tokens: 130 });
    expect((await peek(second)).latestUsage).toMatchObject({
      inputTokens: 30,
      totalTokens: 30,
      cost: { amount: 0.1 },
    });
    const failed = await resume(second, {
      session: "claude-a",
      total: 0.35,
      tokens: 130,
      fail: true,
    });
    expect((await peek(failed)).latestUsage).toMatchObject({ totalTokens: 0, cost: { amount: 0 } });

    // A shrunken total is a new baseline, for this run and the next.
    const reset = await resume(failed, { session: "claude-a", total: 0.05, tokens: 20 });
    expect((await peek(reset)).latestUsage).toMatchObject({
      inputTokens: 21,
      cost: { amount: 0.05 },
    });
    const afterReset = await resume(reset, { session: "claude-a", total: 0.08, tokens: 25 });
    expect((await peek(afterReset)).latestUsage).toMatchObject({
      inputTokens: 5,
      cost: { amount: 0.03 },
    });

    // Continued by hand: the managed total is the baseline for the hook's total.
    const headed = z
      .object({ runId: z.string() })
      .parse(await native("session-start", "claude-a")).runId;
    await native("agent-end", "claude-a", report(0.1, 2));
    await native("session-end", "claude-a", report(0.18, 3));
    const continued = await peek(headed);
    expect(continued.latestUsage).toEqual(report(0.1, 2));
    // Session start, turn end, session end and the one surviving usage row.
    expect(continued.stream.eventCount).toBe(4);
    const { events } = pageSchema.parse(
      await host.bl("usage", "agent", {
        command: "activity",
        operation: "list",
        id: headed,
      }),
    );
    expect(events.filter((event) => event.kind === "usage").map((event) => event.usage)).toEqual([
      report(0.1, 2),
    ]);

    // Missing figures stay unknown without failing the run.
    const bare = await start("claude", { session: "claude-b", total: 0.5 });
    expect((await peek(bare)).latestUsage).toMatchObject({
      totalTokens: null,
      cost: { amount: 0.5 },
    });
    const silent = await start("claude", { session: "claude-c" });
    expect((await peek(silent)).latestUsage).toBeNull();

    // Codex: tokens only, cumulative across resume.
    const codex = await start("codex", { session: "codex-a", tokens: 100 });
    const managedCodex = await peek(codex);
    expect(managedCodex.estimatedCost).toBeNull();
    expect(managedCodex.latestUsage).toEqual({
      scope: "session",
      inputTokens: 60,
      outputTokens: 5,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      totalTokens: 105,
      cost: null,
    });
    const codexAgain = await resume(codex, { session: "codex-a", tokens: 170 });
    expect((await peek(codexAgain)).latestUsage).toMatchObject({
      inputTokens: 70,
      totalTokens: 70,
      cost: null,
    });

    // Pi reports each process on its own, so a later, smaller or larger figure stands as reported.
    for (const amount of [0.3, 0.4]) {
      const { runId } = z
        .object({ runId: z.string() })
        .parse(await native("session-start", "pi-a"));
      await native("session-end", "pi-a", report(amount, 7));
      const pi = await peek(runId);
      expect(pi.latestUsage).toEqual(report(amount, 7));
      expect(pi.stream.eventCount).toBe(3);
    }
  } finally {
    await host.close();
  }
}, 120000);

test("a session resumed after its events expired still reports only what it added", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-usage-"));
  const clock = new ManualClock(1000);
  const open = () => openUsageLake(join(dir, "lake.sqlite"), clock);
  let runtime = await open();
  const native = (event: string, amount?: number) =>
    runtime.invoke("agent", {
      command: "native",
      provider: "claude",
      nativeSessionId: "long-lived",
      cwd: dir,
      event,
      ...(amount === undefined
        ? {}
        : {
            activity: [
              {
                kind: "usage",
                usage: {
                  scope: "session",
                  inputTokens: null,
                  outputTokens: null,
                  cacheReadTokens: null,
                  cacheWriteTokens: null,
                  totalTokens: null,
                  cost: { amount, currency: "USD" },
                },
              },
            ],
          }),
    });
  try {
    const { runId } = z.object({ runId: z.string() }).parse(await native("session-start"));
    await native("session-end", 2);
    clock.advance(1101);
    await runtime.stop();
    runtime = await open();
    const peek = () =>
      runtime.invoke("agent", { command: "activity", operation: "peek", id: runId });
    expect(await peek()).toMatchObject({ latestUsage: null });

    await native("session-start");
    await native("session-end", 2.5);
    expect(await peek()).toMatchObject({ latestUsage: { cost: { amount: 0.5 } } });
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("external Codex prices each observed increment, keeping replay and resumed counters separate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-estimates-"));
  const database = join(dir, "lake.sqlite");
  const clock = new ManualClock(1000);
  let runtime = await openUsageLake(database, clock);
  const native = (event: string, fields: object = {}) =>
    runtime.invoke("agent", {
      command: "native",
      provider: "codex",
      nativeSessionId: "desktop",
      cwd: dir,
      event,
      ...fields,
    });
  const stop = (turnId: string, blocks: number, model?: string | null) =>
    native("agent-end", {
      turnId,
      ...(model === undefined ? {} : { model }),
      activity: codexActivity(blocks),
    });
  const peek = (id: string) =>
    runtime.invoke("agent", {
      command: "activity",
      operation: "peek",
      id,
      showStream: true,
    });
  const estimate = (amount: number, partial = false) => ({ amount, currency: "USD", partial });
  try {
    const { runId } = nativeBinding.parse(await native("session-start", { model: "gpt-6.2-sol" }));
    clock.advance(1010);
    // Stop without a model uses the observed session model.
    await stop("first", 1);
    const first = await peek(runId);
    const firstId = peekSchema.parse(first).stream.id;
    expect(first).toMatchObject({ stream: { endedAt: null }, estimatedCost: estimate(0.125) });

    clock.advance(1020);
    await stop("second", 2, "gpt-6.3-astra");
    // Sol: .02 + .005 + .10; Astra: .08 + .02 + .40, on the same per-turn token mix.
    expect(await peek(runId)).toMatchObject({
      estimatedCost: estimate(0.625),
      latestUsage: codexActivity(2)[0].usage,
    });

    clock.advance(1030);
    await stop("second", 2, "gpt-6.3-astra");
    await stop("first", 1);
    await native("agent-end", { activity: codexActivity(1) });
    expect(await peek(runId)).toMatchObject({
      estimatedCost: estimate(0.625),
      latestUsage: codexActivity(2)[0].usage,
    });

    // A continued turn can report new counters.
    await stop("second", 3, "gpt-6.3-astra");
    clock.advance(1040);
    await stop("third", 4, "new-model-without-a-rate");
    expect(await peek(runId)).toMatchObject({ estimatedCost: estimate(1.125, true) });
    const end = { model: "gpt-6.1-terra", turnId: "third", activity: codexActivity(5) };
    clock.advance(1050);
    // Final catch-up can add tokens after the last Stop.
    await native("session-end", end);
    clock.advance(1060);
    await native("session-end", end);
    await runtime.stop();
    runtime = await openUsageLake(database, clock);
    expect(await peek(firstId)).toMatchObject({
      stream: { endedAt: 1050 },
      estimatedCost: estimate(1.1875, true),
      latestUsage: codexActivity(5)[0].usage,
    });
    expect(
      await runtime.invoke("agent", { command: "activity", operation: "list", id: firstId }),
    ).toMatchObject({
      estimatedCost: estimate(1.1875, true),
    });
    {
      using db = new Database(database, { readonly: true });
      expect(
        db
          .query(`
        SELECT at, turn_id, model, total_tokens, usd FROM run_activity_estimates
        WHERE activity_id = ? ORDER BY at
      `)
          .values(firstId),
      ).toEqual([
        [1010, "first", "gpt-6.2-sol", 70_000, 0.125],
        [1020, "second", "gpt-6.3-astra", 70_000, 0.5],
        [1030, "second", "gpt-6.3-astra", 70_000, 0.5],
        [1040, "third", "new-model-without-a-rate", 70_000, null],
        [1050, "third", "gpt-6.1-terra", 70_000, 0.0625],
      ]);
    }

    clock.advance(1100);
    await native("session-start");
    // A retained old turn is not a reset.
    await stop("first", 1);
    expect(await peek(runId)).toMatchObject({ estimatedCost: null, latestUsage: null });
    // Previous-stream total, no new tokens.
    await native("session-end", end);
    expect(await peek(runId)).toMatchObject({
      estimatedCost: null,
      latestUsage: codexActivity(0)[0].usage,
    });
    clock.advance(1201);
    await runtime.drain();
    expect(await peek(firstId)).toMatchObject({
      estimatedCost: estimate(1.1875, true),
      latestUsage: null,
    });
    await native("session-start");
    // Baseline survives expiry.
    await stop("resumed", 6);
    expect(await peek(runId)).toMatchObject({
      estimatedCost: estimate(0.0625),
      latestUsage: codexActivity(1)[0].usage,
    });

    await native("session-end", { activity: codexActivity(6) });
    await native("session-start");
    // New stream, lower total: harness reset.
    await stop("reset", 1);
    await stop("after-reset", 2);
    expect(await peek(runId)).toMatchObject({
      estimatedCost: estimate(0.125),
      latestUsage: codexActivity(2)[0].usage,
    });
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("upgrade retains old token coverage without pricing it, and incomplete or charged usage stays unpriced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-estimates-upgrade-"));
  const database = join(dir, "lake.sqlite");
  const clock = new ManualClock(1000);
  let runtime = await openUsageLake(database, clock, 1000);
  const stop = (nativeSessionId: string, activity: readonly object[], model?: string) =>
    runtime.invoke("agent", {
      command: "native",
      event: "agent-end",
      provider: "codex",
      nativeSessionId,
      cwd: dir,
      ...(model === undefined ? {} : { model }),
      activity,
    });
  const peek = (id: string) =>
    runtime.invoke("agent", { command: "activity", operation: "peek", id });
  try {
    const model = "gpt-6.2-sol";
    const { runId } = nativeBinding.parse(await stop("legacy", codexActivity(2), model));
    await runtime.stop();
    {
      // The pre-upgrade store had the raw totals and activity events, but no estimate table.
      using db = new Database(database);
      db.run("DELETE FROM run_activity_estimates; DELETE FROM run_activity_estimate_daily");
    }
    clock.advance(1450);
    runtime = await openUsageLake(database, clock, 1000);
    await runtime.invoke("agent", {
      command: "native",
      event: "session-end",
      provider: "codex",
      nativeSessionId: "legacy",
      cwd: dir,
      activity: codexActivity(2),
    });
    expect(await peek(runId)).toMatchObject({
      estimatedCost: null,
      latestUsage: codexActivity(2)[0].usage,
    });
    clock.advance(1500);
    await stop("legacy", codexActivity(3), model);
    expect(await peek(runId)).toMatchObject({
      estimatedCost: { amount: 0.125, currency: "USD", partial: true },
      latestUsage: codexActivity(3)[0].usage,
    });
    {
      using db = new Database(database, { readonly: true });
      expect(
        db
          .query(`
        SELECT at, turn_id, model, total_tokens, usd FROM run_activity_estimates ORDER BY at
      `)
          .values(),
      ).toEqual([
        [1000, null, null, 140_000, null],
        [1500, null, "gpt-6.2-sol", 70_000, 0.125],
      ]);
    }
    const unpriced = [
      { session: "missing-model", model: undefined, activity: codexActivity(1) },
      { session: "missing-writes", model, activity: codexActivity(1, { cacheWriteTokens: null }) },
      { session: "paid-writes", model, activity: codexActivity(1, { cacheWriteTokens: 1 }) },
      {
        session: "reported-charge",
        model,
        activity: codexActivity(1, { cost: { amount: 0.2, currency: "USD" } }),
      },
    ];
    for (const { session, model: observed, activity } of unpriced) {
      const bound = nativeBinding.parse(await stop(session, activity, observed));
      expect(await peek(bound.runId)).toMatchObject({
        estimatedCost: null,
        latestUsage: activity[0].usage,
      });
    }
    const changedCharge = codexActivity(1, { cost: { amount: 0.3, currency: "USD" } });
    const charged = nativeBinding.parse(await stop("reported-charge", changedCharge, model));
    expect(await peek(charged.runId)).toMatchObject({
      estimatedCost: null,
      latestUsage: changedCharge[0].usage,
    });
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("retiring Codex turn detail keeps estimated daily quantities and refuses late closed replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-estimates-retired-"));
  const database = join(dir, "world.db");
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1, 12);
  const clock = new ManualClock(start);
  let runtime = await openUsageLake(database, clock, day, true);
  const report = (event: string, blocks: number, versioned: boolean) =>
    runtime.invoke("agent", {
      command: "native",
      provider: "codex",
      nativeSessionId: "retired-codex",
      cwd: dir,
      model: "gpt-6.2-sol",
      turnId: "first",
      event,
      activity: codexActivity(blocks),
      ...(versioned ? { capture: { version: 1, id: crypto.randomUUID(), observedAt: start } } : {}),
    });
  try {
    const { runId } = nativeBinding.parse(await report("agent-end", 1, true));
    await report("session-end", 1, true);
    const totals = () =>
      runtime.invoke("agent", { command: "activity", operation: "totals", run: runId });
    const result = await totals();
    expect(result).toMatchObject({
      usage: [
        {
          source: "estimated",
          observations: 1,
          inputTokens: 10_000,
          totalTokens: 70_000,
          amount: 0.125,
          amountKnown: 1,
        },
        { source: "reported", observations: 1, totalTokens: 70_000, amount: null },
      ],
    });
    await runtime.stop();
    clock.advance(start + 2 * day);
    runtime = await openUsageLake(database, clock, day, true);
    for (
      let attempt = 0;
      attempt < 100 &&
      runtime.graph.db.query("SELECT 1 FROM run_activity_estimates LIMIT 1").get() !== null;
      attempt++
    )
      await Bun.sleep(10);
    expect(runtime.graph.db.query("SELECT 1 FROM run_activity_estimates LIMIT 1").get()).toBeNull();
    expect(await totals()).toEqual(result);
    await report("agent-end", 2, true);
    await report("metadata", 2, false);
    expect(await totals()).toEqual(result);
    expect(
      await runtime.invoke("agent", { command: "activity", operation: "status" }),
    ).toMatchObject({ lateRefusals: 2, retiredUsageRefusals: 1 });
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

function codexActivity(
  blocks: number,
  patch: { cacheWriteTokens?: number | null; cost?: { amount: number; currency: string } } = {},
) {
  return [
    {
      kind: "usage",
      usage: {
        scope: "session",
        inputTokens: blocks * 10_000,
        cacheReadTokens: blocks * 50_000,
        cacheWriteTokens: 0,
        outputTokens: blocks * 10_000,
        totalTokens: blocks * 70_000,
        cost: null,
        ...patch,
      },
    },
  ] as const;
}

async function openUsageLake(
  database: string,
  clock: ManualClock,
  detailMs = 100,
  removal = false,
): Promise<Runtime> {
  const unavailable = async (): Promise<never> => {
    throw new Error("No processes in this fixture");
  };
  const processes: Processes = {
    listOwned: async () => [],
    launch: unavailable,
    get: unavailable,
    cancel: unavailable,
    acknowledge: unavailable,
  };
  const runtime = new Runtime({ database, clock, processes });
  await runtime.start([
    identity(),
    configureFlags([]),
    agents({ activity: { detailMs, removal } }),
  ]);
  return runtime;
}

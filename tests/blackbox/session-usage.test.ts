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
const peekSchema = z.compile(
  z.object({ stream: z.object({ id: z.string(), eventCount: z.number() }), latestUsage: z.json() }),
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
    expect((await peek(codex)).latestUsage).toEqual({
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
  const clock = new ManualClock(1000);
  const open = async () => {
    const runtime = new Runtime({ database: join(dir, "lake.sqlite"), clock, processes });
    await runtime.start([
      identity(),
      configureFlags([]),
      agents({ activity: { retentionMs: 100 } }),
    ]);
    return runtime;
  };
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
    expect(await peek()).toMatchObject({ latestUsage: null, stream: { expiredAt: 1101 } });

    await native("session-start");
    await native("session-end", 2.5);
    expect(await peek()).toMatchObject({ latestUsage: { cost: { amount: 0.5 } } });
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

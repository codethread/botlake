import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonical, ManualClock, Runtime, type ProcessFact, type Processes } from "@botlake/core";
import { agentAttributes, agents } from "@botlake/extension-agents";
import { batteries } from "@botlake/extension-batteries";
import { identity } from "@botlake/extension-identity";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

const status = z.compile(
  z.strictObject({
    id: z.string(),
    state: z.string(),
    substatus: z.string(),
    settled: z.boolean(),
  }),
);
const row = z.compile(
  z.object({
    id: z.string(),
    state: z.string(),
    attributes: z.record(z.string(), z.json()),
  }),
);
const performed = z.compile(
  z.object({
    edges: z.array(z.object({ relation: z.string() })),
    total: z.number(),
    nextOffset: z.number().nullable(),
  }),
);
const nativeRun = z.compile(z.object({ runId: z.string() }));
const identifier = z.compile(z.object({ id: z.string() }));
test("Agents publishes, binds actual native sessions, fences writes, resumes and retries stored runs", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("agents", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "./flags.ts",
      "./providers.ts",
    ]);
    await Bun.write(
      join(workspace, "flags.ts"),
      `import { agentFlags } from "@botlake/extension-agents";
import { configureFlags } from "@botlake/extension-flags";
export default configureFlags([[agentFlags.codex, true]]);`,
    );
    const childPath = join(workspace, "child.ts");
    await Bun.write(
      childPath,
      `import {spawnSync} from "node:child_process"; import {existsSync,writeFileSync} from "node:fs";
const session=process.env.BL_SESSION_ID??crypto.randomUUID(); const prompt=process.env.TEST_PROMPT; const marker=${JSON.stringify(join(workspace, "attempted"))}; const skip=prompt==="retry"&&existsSync(marker);
if(!skip){const reply=spawnSync("bun",[${JSON.stringify(join(workspace, "node_modules/@botlake/identity/hook.ts"))},"codex"],{encoding:"utf8",input:JSON.stringify({hook_event_name:"SessionStart",session_id:session,cwd:process.cwd(),source:"startup"})});if(reply.status!==0||!JSON.parse(reply.stdout).hookSpecificOutput)throw new Error(reply.stderr+reply.stdout);}
if(prompt==="cancel"){setInterval(()=>{},1000);}else{console.log(JSON.stringify({type:"thread.started",thread_id:session}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"done"}}));if(prompt==="retry"&&!skip){writeFileSync(marker,"attempted");console.log(JSON.stringify({type:"turn.failed",error:{message:"first failure"}}));process.exitCode=1;}else console.log(JSON.stringify({type:"turn.completed"}));}`,
    );
    await Bun.write(
      join(workspace, "providers.ts"),
      `import { agents, builtinProviders, agentFlags } from "@botlake/extension-agents";
let failPreparation = true;
export default agents({
  providers: [{
    ...builtinProviders.codex({ flag: agentFlags.codex }),
    prepare(run) {
      if (run.prompt === "preparation-failure" && failPreparation) {
        failPreparation = false;
        throw new Error("fixture preparation failure");
      }
      return {
        command: ["bun", ${JSON.stringify(childPath)}], stdin: "",
        env: { ...(run.resumes ? { BL_SESSION_ID: run.sessionId } : {}), TEST_PROMPT: run.prompt },
      };
    },
  }],
  aliases: { worker: { provider: "codex" } },
});`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const target = identifier.parse(
      await host.bl("agents", "node", {
        command: "add",
        title: "Run target",
      }),
    );
    const request = {
      seat: "worker",
      cwd: await realpath(workspace),
      prompt: "Inspect the node",
      requestId: "one",
      target: target.id,
    };
    const first = status.parse(await host.bl("agents", "agent", { command: "start", ...request }));
    expect(first.state).toBe("running");
    expect(
      await host.bl(
        "agents",
        "agent",
        {
          command: "native",
          provider: "codex",
          cwd: workspace,
          nativeSessionId: "forged",
          runId: first.id,
          invocation: "stale",
        },
        false,
      ),
    ).toContain("Stale");
    const replay = status.parse(await host.bl("agents", "agent", { command: "start", ...request }));
    expect(replay.id).toBe(first.id);
    expect(
      await host.bl(
        "agents",
        "agent",
        {
          command: "start",
          seat: "worker",
          cwd: workspace,
          prompt: "Changed",
          requestId: "one",
          target: target.id,
        },
        false,
      ),
    ).toContain("different input");
    expect(
      await host.bl("agents", "node", { command: "update", id: first.id, state: "closed" }, false),
    ).toContain("Agents API");
    // Public reconciliation is the synchronization boundary; it observes Botlake's terminal fact.
    const settled = await settle(first.id);
    expect(settled.attributes[agentAttributes.substatus]).toBe("completed");
    expect(
      row.parse(await host.bl("agents", "node", { command: "show", id: target.id })).state,
    ).toBe("active");
    const initialSettings = z
      .object({ systemPrompt: z.string() })
      .parse(settled.attributes[agentAttributes.settings]);
    expect(initialSettings.systemPrompt).toBe(`This run serves node ${target.id}.`);
    const other = join(host.dir, "other-cwd");
    await mkdir(other);
    const retryStart = status.parse(
      await host.bl("agents", "agent", {
        command: "start",
        seat: "worker",
        cwd: other,
        prompt: "retry",
      }),
    );
    async function settle(id: string): Promise<z.infer<typeof row>> {
      let run = row.parse(await host.bl("agents", "node", { command: "show", id }));
      for (
        let attempts = 0;
        attempts < 100 && run.attributes[agentAttributes.settled] !== true;
        attempts++
      ) {
        await host.bl("agents", "agent", { command: "reconcile" });
        run = row.parse(await host.bl("agents", "node", { command: "show", id }));
      }
      return run;
    }
    let retry = await settle(retryStart.id);
    expect(retry.attributes[agentAttributes.substatus]).toBe("execution");

    // Seed historical rows while the disposable lake is stopped. The old admission
    // fingerprint included the default policy even when the caller did not supply it.
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    {
      using db = new Database(join(workspace, ".botlake/world.db"));
      const policy = db.query(
        "INSERT INTO attributes (node_id, key, value) VALUES (?, 'agent/policy', ?)",
      );
      policy.run(first.id, JSON.stringify("stop-on-complete"));
      policy.run(retry.id, JSON.stringify("close-on-complete"));
      const hash = createHash("sha256")
        .update(
          canonical({
            operation: "start",
            parent: null,
            input: { ...request, context: {}, policy: "stop-on-complete" },
          }),
        )
        .digest("hex");
      db.run("UPDATE attributes SET value = ? WHERE node_id = ? AND key = ?", [
        JSON.stringify(hash),
        first.id,
        agentAttributes.requestHash,
      ]);
    }
    await host.botlake(["lake", "start", "--workspace", workspace]);
    for (const [id, substatus] of [
      [first.id, "completed"],
      [retry.id, "execution"],
    ] as const)
      expect(await host.bl("agents", "agent", { command: "show", id })).toMatchObject({
        id,
        substatus,
        settled: true,
      });
    const listRuns = () => host.bl("agents", "agent", { command: "list" });
    const beforeReplay = await listRuns();
    const refused = await host.cli(
      [
        "--workspace",
        workspace,
        "--json",
        "--input",
        JSON.stringify({ command: "start", ...request }),
        "agent",
      ],
      false,
    );
    expect(JSON.parse(z.string().parse(refused))).toMatchObject({ code: "replay" });
    expect(await listRuns()).toEqual(beforeReplay);

    const resumed = status.parse(
      await host.bl("agents", "agent", {
        command: "resume",
        id: first.id,
        prompt: "Continue",
        requestId: "two",
      }),
    );
    const resumedRun = row.parse(
      await host.bl("agents", "node", { command: "show", id: resumed.id }),
    );
    expect(resumedRun.attributes["agent/policy"]).toBeUndefined();
    expect(resumedRun.attributes[agentAttributes.identity]).toBe(
      settled.attributes[agentAttributes.identity],
    );
    expect(resumedRun.attributes[agentAttributes.sessionId]).toBe(
      settled.attributes[agentAttributes.sessionId],
    );
    expect(
      await host.bl(
        "agents",
        "agent",
        {
          command: "native",
          provider: "codex",
          cwd: workspace,
          nativeSessionId: "forged",
          runId: resumed.id,
          invocation: "stale",
        },
        false,
      ),
    ).toContain("Stale");
    const previousActivity = z.string().parse(retry.attributes[agentAttributes.activity]);
    const previousInvocation = z.string().parse(retry.attributes[agentAttributes.invocation]);
    expect(await host.bl("agents", "agent", { command: "acknowledge", id: retry.id })).toEqual({
      id: retry.id,
      acknowledged: true,
    });
    await host.bl("agents", "agent", { command: "retry", id: retry.id });
    retry = await settle(retry.id);
    expect(retry.attributes[agentAttributes.acknowledged]).toBe(false);
    expect(retry.attributes[agentAttributes.activity]).not.toBe(previousActivity);
    expect(z.string().parse(retry.attributes[agentAttributes.invocation])).not.toBe(
      previousInvocation,
    );
    const earlier = z.object({ stream: z.object({ id: z.string(), endedAt: z.number() }) }).parse(
      await host.bl("agents", "agent", {
        command: "activity",
        operation: "list",
        id: previousActivity,
      }),
    );
    expect(earlier.stream.id).toBe(previousActivity);
    expect(retry.attributes["agent/policy"]).toBe("close-on-complete");
    expect(retry.attributes[agentAttributes.substatus]).toBe("completed");
    expect(retry.attributes[agentAttributes.integration]).toBe("output");
    expect(retry.attributes[agentAttributes.sessionConfirmed]).toBe(true);
    const parentA = await settle(
      status.parse(
        await host.bl("agents", "agent", {
          command: "start",
          seat: "worker",
          cwd: other,
          prompt: "parent",
          requestId: "parent-a",
        }),
      ).id,
    );
    const parentB = await settle(
      status.parse(
        await host.bl("agents", "agent", {
          command: "start",
          seat: "worker",
          cwd: other,
          prompt: "parent",
          requestId: "parent-b",
        }),
      ).id,
    );
    const childA = status.parse(
      await host.bl("agents", "agent", {
        command: "resume",
        id: parentA.id,
        prompt: "shared",
        requestId: "shared-resume",
      }),
    );
    expect(
      await host.bl(
        "agents",
        "agent",
        { command: "resume", id: parentB.id, prompt: "shared", requestId: "shared-resume" },
        false,
      ),
    ).toContain("different input");
    expect(
      row.parse(await host.bl("agents", "node", { command: "show", id: childA.id })).attributes[
        agentAttributes.identity
      ],
    ).toBe(parentA.attributes[agentAttributes.identity]);
    // Once the child settles, an active writer cannot be the reason for refusing a fork.
    expect((await settle(childA.id)).attributes[agentAttributes.settled]).toBe(true);
    const fork = await host.cli(
      ["--workspace", workspace, "--json", "agent", "resume", parentA.id, "Fork"],
      false,
    );
    expect(JSON.parse(z.string().parse(fork))).toMatchObject({ code: "resume" });
    const cancellable = status.parse(
      await host.bl("agents", "agent", {
        command: "start",
        seat: "worker",
        cwd: other,
        prompt: "cancel",
      }),
    );
    let bound = false;
    for (let checks = 0; checks < 100 && !bound; checks++)
      bound =
        performed.parse(
          await host.bl("agents", "edge", {
            command: "list",
            id: cancellable.id,
            relation: "performed",
          }),
        ).edges.length > 0;
    expect(bound).toBe(true);
    const beforeRestart = row.parse(
      await host.bl("agents", "node", { command: "show", id: cancellable.id }),
    );
    await host.botlake(["restart-host"]);
    expect(
      row.parse(await host.bl("agents", "node", { command: "show", id: cancellable.id }))
        .attributes[agentAttributes.handle],
    ).toBe(beforeRestart.attributes[agentAttributes.handle]);
    const cancelled = status.parse(
      await host.bl("agents", "agent", { command: "cancel", id: cancellable.id }),
    );
    expect(cancelled.substatus).toBe("requested");
    expect(cancelled.settled).toBe(true);
    const external = nativeRun.parse(
      await host.bl("agents", "agent", {
        command: "native",
        provider: "pi",
        cwd: workspace,
        nativeSessionId: "external",
      }),
    );
    expect(await host.bl("agents", "agent", { command: "show", id: external.runId })).toMatchObject(
      {
        id: external.runId,
        state: "external",
        substatus: null,
        settled: null,
        provider: "pi",
        location: await realpath(workspace),
        attempt: null,
        resultAvailable: false,
        errorAvailable: false,
      },
    );
    expect(
      await host.bl("agents", "agent", { command: "cancel", id: external.runId }, false),
    ).toContain("no stop authority");

    // A queued run restores without launching, and can be abandoned without process custody.
    const prerequisite = identifier.parse(
      await host.bl("agents", "node", {
        command: "add",
        title: "Prerequisite",
      }),
    );
    const waiting = identifier.parse(
      await host.bl("agents", "node", {
        command: "add",
        title: "Waiting work",
      }),
    );
    await host.bl("agents", "edge", {
      command: "add",
      from: waiting.id,
      to: prerequisite.id,
      relation: "depends-on",
    });
    const queued = status.parse(
      await host.bl("agents", "agent", {
        command: "start",
        seat: "worker",
        cwd: workspace,
        prompt: "Wait for prerequisite",
        target: waiting.id,
      }),
    );
    expect(queued.state).toBe("ready");
    await host.botlake(["restart-host"]);
    expect(
      row.parse(await host.bl("agents", "node", { command: "show", id: queued.id })).attributes[
        agentAttributes.handle
      ],
    ).toBeUndefined();
    expect(
      status.parse(await host.bl("agents", "agent", { command: "cancel", id: queued.id })),
    ).toEqual({ id: queued.id, state: "stopped", substatus: "abandoned", settled: true });
    expect(await host.bl("agents", "agent", { command: "acknowledge", id: queued.id })).toEqual({
      id: queued.id,
      acknowledged: true,
    });
    const preparationFailure = status.parse(
      await host.bl("agents", "agent", {
        command: "start",
        seat: "worker",
        cwd: workspace,
        prompt: "preparation-failure",
      }),
    );
    expect(preparationFailure).toEqual({
      id: preparationFailure.id,
      state: "failed",
      substatus: "reconciliation",
      settled: true,
    });
    expect(
      await host.bl("agents", "agent", { command: "acknowledge", id: preparationFailure.id }),
    ).toEqual({ id: preparationFailure.id, acknowledged: true });
    expect(
      await host.bl("agents", "agent", { command: "retry", id: preparationFailure.id }),
    ).toEqual({
      id: preparationFailure.id,
      state: "running",
      substatus: "pending",
      settled: false,
    });
    expect((await settle(preparationFailure.id)).attributes[agentAttributes.substatus]).toBe(
      "completed",
    );
    expect(
      row.parse(await host.bl("agents", "node", { command: "show", id: waiting.id })).state,
    ).toBe("active");
  } finally {
    await host.close();
  }
}, 60000);

const launchFailure = { phase: "terminal", launch_failure: { message: "No executable" } } as const;

test("a launch failure settles and can be retried", async () => {
  await withRun(launchFailure, async (runtime, run) => {
    expect(run).toMatchObject({ state: "failed", substatus: "launch", settled: true });
    const { id } = run;
    expect(await runtime.invoke("agent", { command: "retry", id })).toEqual({
      id,
      state: "running",
      substatus: "pending",
      settled: false,
    });
  });
});

test("a request ID prevents retry of an otherwise retryable launch failure", async () => {
  await withRun({ ...launchFailure, requestId: "once" }, async (runtime, run) => {
    expect(run).toMatchObject({ state: "failed", substatus: "launch", settled: true });
    expect(await rejected(runtime.invoke("agent", { command: "retry", id: run.id }))).toMatchObject(
      { code: "retry" },
    );
  });
});

test("an uncertain cancellation blocks retry and remains unsettled until exit is observed", async () => {
  await withRun({ phase: "running" }, async (runtime, { id }, fact) => {
    fact.phase = "terminal";
    fact.cancellation = { reason: "cancel", stop: "uncertain" };
    await runtime.invoke("agent", { command: "reconcile" });
    const show = () => runtime.invoke("agent", { command: "show", id });
    expect(await show()).toMatchObject({
      state: "stopped",
      substatus: "requested",
      settled: false,
    });
    expect(await rejected(runtime.invoke("agent", { command: "retry", id }))).toMatchObject({
      code: "retry",
    });

    fact.cancellation.stop = "observed";
    fact.exit = { code: 1, signal: null };
    await runtime.invoke("agent", { command: "reconcile" });
    expect(await show()).toMatchObject({
      state: "stopped",
      substatus: "requested",
      settled: true,
      sessionId: "fixture",
      errorAvailable: false,
    });
    expect(runtime.graph.show(id).attributes[agentAttributes.sessionConfirmed]).toBe(true);
  });
});

test("terminal custody without an exit blocks retry until reconciliation observes the exit", async () => {
  await withRun({ phase: "running" }, async (runtime, { id }, fact) => {
    fact.phase = "terminal";
    await runtime.invoke("agent", { command: "reconcile" });
    const show = () => runtime.invoke("agent", { command: "show", id });
    expect(await show()).toMatchObject({
      state: "failed",
      substatus: "reconciliation",
      settled: false,
    });
    expect(await rejected(runtime.invoke("agent", { command: "retry", id }))).toMatchObject({
      code: "retry",
    });

    fact.exit = { code: 0, signal: null };
    await runtime.invoke("agent", { command: "reconcile" });
    expect(await show()).toMatchObject({ state: "stopped", substatus: "completed", settled: true });
  });
});

test("await agent-run-stopped distinguishes stopped runs from running ones", async () => {
  await withRun({ phase: "running" }, async (runtime, _run, fact) => {
    const probe = () =>
      runtime.invoke("await", {
        query: "agent-run-stopped",
        minCount: 1,
        timeoutSecs: 0,
      });
    expect(await probe()).toMatchObject({ reason: "timeout", count: 0 });
    fact.phase = "terminal";
    fact.exit = { code: 0, signal: null };
    await runtime.invoke("agent", { command: "reconcile" });
    expect(await probe()).toMatchObject({ reason: "satisfied", count: 1 });
  });
});

// Supply custody facts to a real lake without relying on a process race to hide an exit.
async function withRun(
  { requestId, ...initial }: Pick<ProcessFact, "phase" | "launch_failure"> & { requestId?: string },
  check: (runtime: Runtime, run: z.infer<typeof status>, fact: ProcessFact) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "botlake-agents-"));
  const output = { stdout_ref: join(dir, "stdout"), stderr_ref: join(dir, "stderr") };
  const facts: ProcessFact[] = [];
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected custody operation");
  };
  const processes: Processes = {
    listOwned: async () => facts,
    async launch({ owner, key }) {
      const fact: ProcessFact = {
        owner,
        key,
        handle: key,
        output,
        ...(facts.length === 0 ? initial : { phase: "running" }),
      };
      facts.push(fact);
      return fact;
    },
    get: unavailable,
    cancel: unavailable,
    acknowledge: unavailable,
  };
  const runtime = new Runtime({
    database: join(dir, "lake.sqlite"),
    clock: new ManualClock(),
    processes,
  });
  try {
    await Bun.write(output.stdout_ref, JSON.stringify({ session_id: "fixture", result: "done" }));
    await Bun.write(output.stderr_ref, "");
    await runtime.start([batteries(), identity(), agents()]);
    const run = status.parse(
      await runtime.invoke("agent", {
        command: "start",
        seat: "claude",
        cwd: dir,
        prompt: "Start",
        requestId,
      }),
    );
    const [fact] = facts;
    if (fact === undefined) throw new Error("Run did not launch");
    await check(runtime, run, fact);
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

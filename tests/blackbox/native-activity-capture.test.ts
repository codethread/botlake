import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { registrationSchema } from "@botlake/native-session";
import { z } from "zod";

const plugin = resolve(import.meta.dir, "../../plugins/identity");
const received = z.discriminatedUnion("op", [
  z.object({ op: z.enum(["status", "start"]), workspace: z.string() }),
  z.object({
    op: z.literal("agent"),
    input: registrationSchema.safeExtend({ command: z.literal("native") }),
  }),
  z.object({ op: z.literal("stalled"), pid: z.number() }),
]);
const body = "fixture output, not the input";
const tool = { tool_use_id: "call", tool_name: "Bash", tool_input: { command: "fixture input" } };

// Only the CLI responses are simulated. The hook, stdin pipes, deadlines and retry run as shipped.
test("native hooks negotiate once, keeping legacy excerpts exact and v1 retries textless", async () => {
  await fixture(async ({ dir, hook, observed }) => {
    for (const coreVersion of ["0.18.1", undefined, 19, "0.19", "0.19.0-rc.1", "0.019.0"]) {
      expect(
        await hook(
          "claude",
          "PostToolUse",
          { ...tool, tool_response: { stdout: body } },
          { coreVersion },
        ),
      ).toEqual({ out: "{}\n", err: "" });
      expect(await observed()).toEqual([
        { op: "status", workspace: dir },
        {
          op: "agent",
          input: {
            command: "native",
            provider: "claude",
            nativeSessionId: "session",
            cwd: dir,
            event: "metadata",
            nativeEvent: "PostToolUse",
            audience: "unknown",
            turnId: "prompt",
            capabilities: ["activity", "tools", "messages", "model", "session-end"],
            activity: [
              {
                kind: "tool-ended",
                tool: "Bash",
                callId: "call",
                turnId: "prompt",
                outcome: "completed",
                summary: "fixture input",
                truncated: false,
              },
            ],
          },
        },
      ]);
    }
    const modern = await hook(
      "claude",
      "PostToolUse",
      {
        ...tool,
        tool_response: {
          stdout: body,
          stderr: "fixture stderr",
          persistedOutputSize: 1000,
          persistedOutputPath: "/not-read",
        },
      },
      { ack: "second" },
    );
    expect(modern).toEqual({ out: "{}\n", err: "" });
    const deliveries = await observed();
    expect(deliveries).toHaveLength(3);
    const [status, initial, retry] = deliveries;
    expect(status).toEqual({ op: "status", workspace: dir });
    if (initial?.op !== "agent" || retry?.op !== "agent") throw new Error("Expected two sends");
    expect(initial.input.capture?.version).toBe(1);
    expect(initial.input.capture?.observedAt).toBeGreaterThan(0);
    const offered = `${body}\nfixture stderr`;
    const detail = {
      kind: "tool-ended",
      tool: "Bash",
      callId: "call",
      turnId: "prompt",
      outcome: "completed",
      summary: "",
      truncated: false,
      sourceTruncated: true,
    } as const;
    expect(initial.input.activity).toEqual([{ ...detail, text: whole(offered) }]);
    expect(retry.input).toEqual({
      ...initial.input,
      activity: [{ ...detail, text: gap(offered) }],
    });

    const transcript = join(dir, "usage.jsonl");
    await Bun.write(
      transcript,
      '{"type":"cost-state","totalCostUSD":0.25,"modelUsage":{"fixture":{"inputTokens":2,"outputTokens":3,"cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}',
    );
    expect(
      (
        await hook(
          "claude",
          "Stop",
          { last_assistant_message: body, transcript_path: transcript },
          { ack: "second" },
        )
      ).err,
    ).toBe("");
    const [, stop, stopRetry] = await observed();
    if (stop?.op !== "agent" || stopRetry?.op !== "agent")
      throw new Error("Expected Stop and retry");
    const [message, usage] = stop.input.activity ?? [];
    if (message?.kind !== "message" || usage?.kind !== "usage")
      throw new Error("Expected message followed by usage");
    expect(usage).toMatchObject({ kind: "usage", usage: { inputTokens: 2, outputTokens: 3 } });
    expect(stopRetry.input).toEqual({
      ...stop.input,
      activity: [{ ...message, text: gap(body) }, usage],
    });

    const startup = await hook("claude", "SessionStart", {}, { down: true });
    expect(startup.out).toContain("fixture context");
    const started = await observed();
    expect(started.map((event) => event.op)).toEqual(["status", "start", "agent"]);
    expect(started[2]).toMatchObject({ input: { capture: { version: 1 } } });
    const stopped = await hook("claude", "Stop", { last_assistant_message: body }, { down: true });
    expect(stopped.err).toBe("Botlake tracking unavailable: lake status failed\n");
    expect((await observed()).map((event) => event.op)).toEqual(["status"]);
  });
});

test("Claude PostToolUse supplied text", async () => {
  await fixture(async ({ dir, hook, observed }) => {
    const filePath = join(dir, "read-reference");
    const readText = "supplied Read text ✓\n";
    await Bun.write(filePath, "reference contents, not supplied text");
    const file = { filePath, numLines: 1, startLine: 2, totalLines: 3 };
    const readInput = { file_path: filePath };
    const readResponse = { type: "text", file: { ...file, content: readText } };
    for (const [id, toolName, response, text, sourceTruncated] of [
      ["literal", "OtherTool", body, whole(body)],
      ["empty", "Bash", "", whole("")],
      ["read", "Read", readResponse, whole(readText)],
      ["absent", "Read", undefined, notOffered],
      ["nontext", "Read", { ...readResponse, type: "image" }, notOffered],
      ["untagged", "Read", { file: readResponse.file }, notOffered],
      ["metadata", "Read", { type: "text", file }, notOffered],
      ["nonstring", "Read", { type: "text", file: { ...file, content: 1 } }, notOffered],
      ["other", "OtherTool", readResponse, notOffered],
      [
        "bash",
        "Bash",
        {
          stdout: body,
          stderr: "stderr",
          persistedOutputPath: filePath,
          persistedOutputSize: 1000,
        },
        whole(`${body}\nstderr`),
        true,
      ],
    ] as const) {
      expect(
        await hook("claude", "PostToolUse", {
          tool_use_id: id,
          tool_name: toolName,
          tool_input: toolName === "Read" ? readInput : tool.tool_input,
          tool_response: response,
        }),
      ).toEqual({ out: "{}\n", err: "" });
      const deliveries = await observed();
      const [, result] = deliveries;
      expect(deliveries).toHaveLength(2);
      expect(deliveries[0]).toEqual({ op: "status", workspace: dir });
      if (result?.op !== "agent") throw new Error(`Expected capture for ${id}`);
      expect(result.input.capture?.version).toBe(1);
      expect(result.input.activity).toEqual([
        {
          kind: "tool-ended",
          tool: toolName,
          callId: id,
          turnId: "prompt",
          outcome: "completed",
          summary: "",
          truncated: false,
          text,
          ...(sourceTruncated === undefined ? {} : { sourceTruncated }),
        },
      ]);
    }

    expect(
      await hook("claude", "PostToolUseFailure", { ...tool, tool_response: body, error: "failed" }),
    ).toEqual({ out: "{}\n", err: "" });
    expect((await observed())[1]).toMatchObject({
      input: { activity: [{ outcome: "failed", text: whole("failed") }] },
    });

    expect(
      await hook(
        "claude",
        "PostToolUse",
        { ...tool, tool_name: "Read", tool_input: readInput, tool_response: readResponse },
        { coreVersion: "0.18.1" },
      ),
    ).toEqual({ out: "{}\n", err: "" });
    // Compare the stub's unparsed input so unknown fields cannot be stripped by the test parser.
    const cliLog = await Bun.file(join(dir, "received")).text();
    expect(
      cliLog
        .trimEnd()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    ).toEqual([
      { op: "status", workspace: dir },
      {
        op: "agent",
        input: {
          command: "native",
          provider: "claude",
          nativeSessionId: "session",
          cwd: dir,
          event: "metadata",
          nativeEvent: "PostToolUse",
          audience: "unknown",
          turnId: "prompt",
          capabilities: ["activity", "tools", "messages", "model", "session-end"],
          activity: [
            {
              kind: "tool-ended",
              tool: "Read",
              callId: "call",
              turnId: "prompt",
              outcome: "completed",
              summary: JSON.stringify(readInput),
              truncated: false,
            },
          ],
        },
      },
    ]);
  });
});

test("supplied hook text stays distinct from hidden, missing and empty results", async () => {
  await fixture(async ({ dir, hook, observed }) => {
    const rollout = join(dir, "fixture-rollout");
    await Bun.write(
      rollout,
      ["other", "call", "failed", "empty"]
        .map((id) =>
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "CommandExecution",
                id,
                status: id === "failed" ? "failed" : "completed",
                exit_code: id === "failed" ? 7 : 0,
                aggregated_output: id === "empty" ? "" : `${id} output`,
              },
            },
          }),
        )
        .join("\n"),
    );
    for (const [id, text] of [
      ["call", whole("call output")],
      ["failed", whole("failed output")],
      ["empty", whole("")],
      ["missing", notOffered],
    ] as const) {
      expect(
        (
          await hook("codex", "PostToolUse", {
            ...tool,
            tool_use_id: id,
            transcript_path: rollout,
            tool_response: "unused",
          })
        ).err,
      ).toBe("");
      expect((await observed())[1]).toMatchObject({
        input: {
          activity: [
            { callId: id, summary: "", outcome: id === "failed" ? "failed" : "completed", text },
          ],
        },
      });
    }
    await hook(
      "claude",
      "PostToolUseFailure",
      { ...tool, error: "", is_interrupt: true },
      { ack: "second" },
    );
    const [, first, second] = await observed();
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      input: { activity: [{ outcome: "cancelled", summary: "", text: whole("") }] },
    });
    await hook("claude", "UserPromptSubmit", { prompt: "fixture prompt" });
    expect((await observed())[1]).toMatchObject({
      input: { activity: [{ messageId: "prompt", text: whole("fixture prompt") }] },
    });
    await hook("claude", "Stop", { last_assistant_message: "fixture reply" });
    expect((await observed())[1]).not.toHaveProperty("input.activity.0.messageId");
  });
});

test("Pi acknowledges scoped unacknowledged counts once, including after a failed status", async () => {
  await fixture(async ({ dir, run, observed }) => {
    const otherWorkspace = join(dir, "other");
    await mkdir(otherWorkspace);
    const driver = join(dir, "pi-fixture.ts");
    await Bun.write(
      driver,
      `import extend from ${JSON.stringify(join(plugin, "pi.ts"))};
      const handlers = new Map(); extend({on(name, handle) { handlers.set(name, handle); }});
      const emit = (name, event, session = "pi") => handlers.get(name)(event, {
        cwd: process.cwd(), sessionManager: { getSessionId: () => session },
      });
      const control = (value) => Bun.write("control", JSON.stringify(value));
      const tool = (result, isError = false) => emit("tool_execution_end", { toolName: "bash", toolCallId: "a", result, isError });
      await control({coreVersion:"0.18.1",ack:"never"});
      await emit("model_select", {});
      await control({coreVersion:"0.19.0",ack:"never"});
      await tool({ structuredContent: { output: "fixture structured", truncated: false }, content: [{type:"text",text:"display"}], details:{truncation:{truncated:true}} });
      await control({coreVersion:"0.19.0",down:true});
      await emit("model_select", {});
      await control({coreVersion:"0.19.0"});
      await emit("model_select", {}, "sibling");
      process.env.BL_WORKSPACE = ${JSON.stringify(otherWorkspace)};
      await emit("model_select", {});
      process.env.BL_WORKSPACE = ${JSON.stringify(dir)};
      await control({coreVersion:"0.19.0",ack:"second"});
      await Promise.all([emit("model_select", {}), emit("thinking_level_select", {})]);
      await control({coreVersion:"0.19.0"});
      await tool({content:[{type:"text",text:""}],details:{truncation:{truncated:true}}}, true);
      await tool({structuredContent:{hidden:"not sent"},content:[{type:"image",data:"not sent"}]});
      await emit("message_end", {message:{role:"assistant",responseId:"not-a-message-id",content:[{type:"text",text:""}]} });
    `,
    );
    const { err } = await run(driver);
    expect(err.split("\n").filter(Boolean)).toEqual([
      "Botlake tracking unavailable: native acknowledgement failed",
      "Botlake tracking unavailable: native acknowledgement failed",
      "Botlake tracking unavailable: lake status failed",
    ]);
    const rows = await observed();
    expect(rows.filter(({ op }) => op === "status")).toHaveLength(10);
    expect(rows.filter(({ op }) => op === "start")).toHaveLength(0);
    const [legacy, ...payloads] = rows.flatMap((row) => (row.op === "agent" ? [row.input] : []));
    expect(legacy?.capture).toBeUndefined();
    expect(payloads.map((row) => row.capture?.lostObservations)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      2,
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(payloads[4]).toEqual(payloads[5]);
    expect(payloads[0]?.activity?.[0]).toMatchObject({
      outcome: "completed",
      sourceTruncated: false,
      text: whole("fixture structured"),
    });
    expect(payloads[1]?.activity?.[0]).toMatchObject({
      sourceTruncated: false,
      text: gap("fixture structured"),
    });
    expect(payloads[8]?.activity?.[0]).toMatchObject({
      outcome: "failed",
      sourceTruncated: true,
      text: whole(""),
    });
    expect(payloads[9]?.activity?.[0]).toMatchObject({ text: notOffered });
    expect(payloads[10]?.activity?.[0]).not.toHaveProperty("messageId");
    expect(payloads[10]?.activity?.[0]).toMatchObject({ role: "assistant", text: whole("") });
  });
});

test("a timed out, unread stdin is closed and the child is gone before retry", async () => {
  await fixture(async ({ hook, observed }) => {
    const prompt = "X".repeat(1024 * 1024 + 1);
    expect((await hook("claude", "UserPromptSubmit", { prompt }, { ack: "stall-first" })).err).toBe(
      "",
    );
    const [, stalled, retry] = await observed();
    if (stalled?.op !== "stalled") throw new Error("Expected stalled child");
    expect(() => process.kill(stalled.pid, 0)).toThrow();
    expect(retry).toMatchObject({
      input: { capture: { version: 1 }, activity: [{ text: gap(prompt) }] },
    });
  });
}, 10000);

const notOffered = {
  kind: "gap",
  reason: "not-offered",
  offeredBytes: null,
  capturedBytes: 0,
} as const;
function whole(value: string) {
  return {
    kind: "whole",
    value,
    offeredBytes: Buffer.byteLength(value),
    capturedBytes: Buffer.byteLength(value),
  } as const;
}
function gap(value: string) {
  return {
    kind: "gap",
    reason: "transport",
    offeredBytes: Buffer.byteLength(value),
    capturedBytes: 0,
  } as const;
}

interface Control {
  coreVersion?: unknown;
  down?: boolean;
  ack?: "second" | "never" | "stall-first";
}

async function fixture(
  verify: (fixture: {
    dir: string;
    observed: () => Promise<z.infer<typeof received>[]>;
    run: (
      script: string,
      args?: string[],
      input?: unknown,
    ) => Promise<{ out: string; err: string }>;
    hook: (
      provider: string,
      event: string,
      input: object,
      control?: Control,
    ) => Promise<{ out: string; err: string }>;
  }) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "activity-mocked-cli-")));
  const log = join(dir, "received");
  const fake = join(dir, "cli.ts");
  try {
    for (const sub of ["home", "bl-home", "state"]) await mkdir(join(dir, sub));
    for (const exe of ["botlake", "bl"]) {
      await Bun.write(
        join(dir, exe),
        `#!/bin/sh\nexec "$FIXTURE_BUN" "$FIXTURE_CLI" ${exe} "$@"\n`,
      );
      await chmod(join(dir, exe), 0o700);
    }
    await Bun.write(log, "");
    await Bun.write(
      fake,
      `import { appendFileSync } from "node:fs";
      const [exe, ...argv] = process.argv.slice(2);
      const control = await Bun.file("control").json();
      const prior = (await Bun.file("received").text()).trim().split("\\n").filter(Boolean).map((line) => JSON.parse(line));
      const save = (row) => appendFileSync("received", JSON.stringify(row) + "\\n");
      if (exe === "botlake") {
        const [lake, op, flag, workspace] = argv;
        if (argv.length !== 4 || lake !== "lake" || !["status","start"].includes(op) || flag !== "--workspace") process.exit(2);
        save({op, workspace});
        if (op === "status" && control.down) process.exit(1);
        console.log(JSON.stringify({coreVersion: control.coreVersion}));
      } else {
        if (argv.length !== 7 || argv[0] !== "--workspace" || argv[2] !== "--identity" || argv[4] !== "--input" || argv[5] !== "-" || argv[6] !== "agent") process.exit(2);
        if (control.ack === "stall-first") {
          const stalled = prior.find((row) => row.op === "stalled");
          if (stalled === undefined) {
            save({op:"stalled",pid:process.pid});
            await Bun.sleep(6500);
            process.exit(2);
          }
          try { process.kill(stalled.pid, 0); process.exit(2); } catch {}
        }
        const input = await Bun.stdin.json();
        save({op:"agent",input});
        if (control.ack === "never" || (control.ack === "second" && !prior.some((row) => row.input?.capture?.id === input.capture?.id))) {
          console.error("body does not belong on stderr");
          console.log(JSON.stringify({identity:bodyFrom(input), rejected:bodyFrom(input)}));
        } else console.log(JSON.stringify({identity:argv[3],nodeId:"fixture",instruction:"fixture",runId:"fixture",external:true,systemPrompt:"fixture context"}));
      }
      function bodyFrom(input) { return input.activity?.[0]?.text?.value ?? "invalid acknowledgement"; }
    `,
    );
    async function run(script: string, args: string[] = [], input?: unknown) {
      const child = Bun.spawn([process.execPath, script, ...args], {
        cwd: dir,
        timeout: 9800,
        killSignal: "SIGKILL",
        env: {
          HOME: join(dir, "home"),
          XDG_STATE_HOME: join(dir, "state"),
          BL_HOME: join(dir, "bl-home"),
          BL_WORKSPACE: dir,
          BL_BIN: join(dir, "bl"),
          PATH: dir,
          FIXTURE_BUN: process.execPath,
          FIXTURE_CLI: fake,
        },
        stdin: input === undefined ? "ignore" : new Blob([JSON.stringify(input)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      expect(code).toBe(0);
      return { out, err };
    }
    await verify({
      dir,
      run,
      async observed() {
        const lines = (await Bun.file(log).text()).trim().split("\n").filter(Boolean);
        await Bun.write(log, "");
        return lines.map((line) => received.parse(JSON.parse(line)));
      },
      async hook(provider, event, input, control) {
        await Bun.write(
          join(dir, "control"),
          JSON.stringify({ coreVersion: "0.19.0", ...control }),
        );
        return run(join(plugin, "hook.ts"), [provider], {
          hook_event_name: event,
          session_id: "session",
          cwd: dir,
          prompt_id: "prompt",
          ...input,
        });
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

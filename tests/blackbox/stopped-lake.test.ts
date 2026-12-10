import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { system } from "./fixtures/system.ts";

const lakes = z.array(z.object({ name: z.string() }));

test("only a new native session starts a stopped lake", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("stopped", [
      "@botlake/extension-identity",
      "@botlake/extension-flags",
      "@botlake/extension-agents",
    ]);
    const piHost = join(workspace, "pi-host.ts");
    await Bun.write(
      piHost,
      `import identity from "@botlake/identity/pi";
const { name, entries = [], ...event } = await Bun.stdin.json();
const handlers = new Map(); identity({ on(key, fn) { handlers.set(key, fn); } });
await handlers.get(name)(event, { cwd: process.cwd(), sessionManager: { getSessionId: () => "pi-session", getEntries: () => entries } });`,
    );
    const hook = join(workspace, "node_modules/@botlake/identity/hook.ts");
    const env = { ...host.env, BL_WORKSPACE: workspace, BL_RUN_REFERENCE: undefined };
    async function fire(argv: string[], event: object) {
      const child = Bun.spawn(["bun", ...argv], {
        cwd: workspace,
        env,
        stdin: new Blob([JSON.stringify(event)]),
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([child.exited, child.stderr.text()]);
      expect(code, stderr).toBe(0);
      return stderr;
    }
    const running = async () => lakes.parse(await host.botlake(["lake", "list"])).length === 1;

    const tool = { tool_name: "Bash", tool_use_id: "call", tool_input: { command: "true" } };
    const hooks = {
      starts: [
        { hook_event_name: "SessionStart", source: "startup" },
        { hook_event_name: "SessionStart", source: "clear" },
      ],
      later: [
        { hook_event_name: "SessionStart", source: "resume" },
        { hook_event_name: "SessionStart", source: "compact" },
        { hook_event_name: "UserPromptSubmit", prompt: "hello" },
        { hook_event_name: "PreToolUse", ...tool },
        { hook_event_name: "PostToolUse", ...tool },
        { hook_event_name: "Stop" },
        { hook_event_name: "SessionEnd" },
      ],
    };
    const message = { type: "message" };
    const pi = {
      starts: [
        { name: "session_start", reason: "startup", entries: [{ type: "model_change" }] },
        { name: "session_start", reason: "new" },
        { name: "session_start", reason: "fork", entries: [message] },
      ],
      later: [
        { name: "session_start", reason: "startup", entries: [message] },
        { name: "session_start", reason: "resume", entries: [message] },
        { name: "session_start", reason: "reload" },
        { name: "before_agent_start", systemPrompt: "" },
        { name: "agent_start" },
        { name: "tool_execution_start", toolCallId: "call", toolName: "bash", args: {} },
        { name: "agent_end" },
        { name: "session_shutdown" },
      ],
    };
    for (const { argv, events } of [
      { argv: [hook, "claude"], events: hooks },
      { argv: [hook, "codex"], events: hooks },
      { argv: [piHost], events: pi },
    ]) {
      const send = (event: object) =>
        fire(argv, { session_id: "session", cwd: workspace, ...event });
      for (const event of events.later) {
        expect(await send(event)).toContain("Botlake tracking unavailable");
        expect(await running(), JSON.stringify(event)).toBe(false);
      }
      for (const event of events.starts) {
        expect(await send(event)).toBe("");
        expect(await running(), JSON.stringify(event)).toBe(true);
        await host.botlake(["lake", "stop", "--workspace", workspace]);
      }
    }
  } finally {
    await host.close();
  }
}, 120_000);

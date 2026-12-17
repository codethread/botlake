import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { z } from "zod";

const repo = resolve(import.meta.dir, "../..");
const hookOutput = z.strictObject({
  hookSpecificOutput: z
    .object({ hookEventName: z.string(), additionalContext: z.string() })
    .optional(),
  systemMessage: z.string().optional(),
});
const row = z.strictObject({
  v: z.literal(1),
  event: z.enum(["session_start", "prompt", "file", "reply", "session_end"]),
  ts: z.iso.datetime(),
  session_id: z.string(),
  prompt_id: z.string().nullable(),
  cwd: z.string(),
  model: z.string().nullable(),
  thinking_level: z.string().nullable(),
  text: z.string().optional(),
  tool: z.string().optional(),
  file_path: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  botlake: z.strictObject({
    managed: z.boolean(),
    run_id: z.string().nullable(),
    mode: z.string().nullable(),
    source: z.string().nullable(),
    transcript_path: z.string().nullable(),
  }),
});

let dir: string;
let plugin: string;
beforeAll(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), "bl-dialogue-"));
  const output = join(dir, "plugins");
  plugin = join(output, "botlake-identity");
  run([join(repo, "scripts/plugins.ts"), output], dir, { HOME: dir });
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

test.each(["codex", "claude"] as const)(
  "%s writes v1 dialogue evidence even outside a lake",
  async (provider) => {
    const f = await fixture(provider);
    const session_id = `${provider}-session`;
    const transcript_path = join(f.home, "session.jsonl");
    const send = (hook_event_name: string, data: object = {}, env: NodeJS.ProcessEnv = {}) =>
      run(
        [join(plugin, "hook.ts"), provider],
        f.cwd,
        { ...f.env, ...env },
        { session_id, cwd: f.cwd, transcript_path, hook_event_name, ...data },
      );
    await f.enable(f.cwd);
    expect(JSON.parse(send("UserPromptSubmit", { prompt: "Not opted in" }))).toEqual({});
    expect(await readdir(f.state)).toEqual([]);
    send("UserPromptSubmit", { prompt: "No project opt-in" }, { XDG_STATE_HOME: "." });
    expect(await readdir(f.cwd)).toEqual(["botlake"]);

    await f.enable();
    const binding =
      provider === "claude"
        ? { BL_RUN_REFERENCE: "sample-run:invocation", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }
        : {};
    const turn =
      provider === "claude" ? { prompt_id: "submission-1" } : { turn_id: "submission-1" };
    const start = hookOutput.parse(
      JSON.parse(send("SessionStart", { source: "resume", model: "example-model" }, binding)),
    );
    expect(start.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(start.hookSpecificOutput?.additionalContext).toContain("Botlake identity");
    send(
      "UserPromptSubmit",
      { ...turn, prompt: '/synthetic\nquoted "text"', effort: { level: "high" } },
      binding,
    );
    send("PreToolUse", { ...turn, tool_name: "Read", tool_use_id: "read-1" }, binding);
    send(
      "PostToolUse",
      {
        ...turn,
        tool_name: "Read",
        tool_use_id: "read-1",
        tool_input: { file_path: "sample.ts", command: "example-command" },
        tool_response: "not dialogue",
      },
      binding,
    );
    await writeFile(
      transcript_path,
      JSON.stringify({
        type: "assistant",
        message: {
          model: "reply-model",
          content: [
            { type: "thinking", thinking: "private reasoning" },
            { type: "text", text: "Synthetic final answer" },
          ],
        },
      }) + "\n",
    );
    send("Stop", { ...turn, last_assistant_message: "Synthetic final answer" }, binding);
    send("SessionEnd", { ...turn, reason: "quit" }, binding);
    send("UserPromptSubmit", { ...turn, agent_id: "child", prompt: "Subagent text" }, binding);
    send(
      "UserPromptSubmit",
      { ...turn, prompt: "Window title text" },
      { ...binding, HARNESS_WINDOW_TITLE_CHILD: "1" },
    );
    send("UserPromptSubmit", {
      BL_RUN_REFERENCE: "payload-not-env",
      source: "not-provenance",
      prompt: "Another submission",
    });

    const log = f.log(provider, session_id);
    const records = await recordsAt(log);
    expect(records.map(({ event }) => event)).toEqual([
      "session_start",
      "prompt",
      "file",
      "reply",
      "session_end",
      "prompt",
    ]);
    expect(
      records
        .slice(0, 5)
        .every(
          (record) =>
            record.cwd === f.cwd &&
            record.session_id === session_id &&
            record.botlake.transcript_path === transcript_path,
        ),
    ).toBe(true);
    expect(records[0]).toMatchObject({ reason: "resume", prompt_id: null, model: "example-model" });
    expect(records[1]).toMatchObject({
      text: '/synthetic\nquoted "text"',
      thinking_level: "high",
      prompt_id: "submission-1",
      model: null,
    });
    expect(records[2]).toMatchObject({
      tool: "Read",
      file_path: "sample.ts",
      prompt_id: "submission-1",
      ...(provider === "codex" ? { command: "example-command" } : {}),
    });
    expect(records[3]).toMatchObject({
      text: "Synthetic final answer",
      prompt_id: "submission-1",
      model: provider === "claude" ? "reply-model" : null,
    });
    expect(records[4]).toMatchObject({ reason: "quit", prompt_id: "submission-1" });
    expect(records[1]?.botlake).toEqual({
      managed: provider === "claude",
      run_id: provider === "claude" ? "sample-run" : null,
      mode: provider === "claude" ? "sdk-cli" : null,
      source: null,
      transcript_path,
    });
    expect(records[5]?.prompt_id).toBeNull();
    expect(records[5]?.botlake).toEqual({
      managed: false,
      run_id: null,
      mode: null,
      source: null,
      transcript_path,
    });
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    const captured = await readFile(log, "utf8");
    expect(captured).not.toContain("not dialogue");
    expect(captured).not.toContain("private reasoning");
  },
);

test("capture refuses unsafe paths without changing Identity hook output", async () => {
  const f = await fixture("unsafe");
  const victim = join(f.home, "untouched");
  await writeFile(victim, "sentinel\n");
  const fire = (session_id: string, env: NodeJS.ProcessEnv = f.env, name = "UserPromptSubmit") =>
    hookOutput.parse(
      JSON.parse(
        run([join(plugin, "hook.ts"), "claude"], f.cwd, env, {
          hook_event_name: name,
          session_id,
          cwd: f.cwd,
          prompt: "Synthetic input",
        }),
      ),
    );
  const directory = join(f.state, "claude-dialogue");
  const before = fire("unsafe", f.env, "SessionStart");
  expect(before.hookSpecificOutput?.additionalContext).toContain("Botlake identity");
  await f.enable();
  await symlink(f.cwd, directory);
  expect(fire("unsafe", f.env, "SessionStart")).toEqual(before);
  expect(await readdir(f.cwd)).toEqual([]);
  await rm(directory);
  await mkdir(directory, { mode: 0o700 });
  await symlink(victim, f.log("claude", "symlink"));
  await link(victim, f.log("claude", "hardlink"));
  await mkdir(f.log("claude", "not-a-file"));
  const fifo = Bun.spawnSync(["mkfifo", f.log("claude", "pipe")]);
  expect(fifo.exitCode, fifo.stderr.toString()).toBe(0);
  for (const id of ["symlink", "hardlink", "not-a-file", "pipe", "../escape", "..\\escape"])
    expect(fire(id)).toEqual({});
  expect((await readdir(f.state)).toSorted()).toEqual(["botlake", "claude-dialogue"]);
  expect(await readFile(victim, "utf8")).toBe("sentinel\n");
  await rm(join(f.state, "botlake/dialogue.enabled"));
  await symlink(victim, join(f.state, "botlake/dialogue.enabled"));
  fire("not-opted-in");
  expect((await readdir(directory)).toSorted()).toEqual([
    "hardlink.jsonl",
    "not-a-file.jsonl",
    "pipe.jsonl",
    "symlink.jsonl",
  ]);

  // With XDG unset, the marker and records live under the fixture's HOME.
  const fallback = join(f.home, ".local/state");
  await f.enable(fallback);
  fire("default-location", { HOME: f.home });
  expect(await recordsAt(join(fallback, "claude-dialogue/default-location.jsonl"))).toHaveLength(1);
});

test.each(["print", "json"] as const)(
  "Pi %s records raw input once and leaves typed messages alone",
  async (mode) => {
    const f = await fixture(`pi-${mode}`);
    const driver = join(f.cwd, "fixture.ts");
    await writeFile(
      driver,
      `
import identity from ${JSON.stringify(join(plugin, "pi.ts"))};
const { mode } = await Bun.stdin.json();
let sid = "first-session";
const ctx = {
  mode, cwd: process.cwd(),
  sessionManager: { getSessionId: () => sid, getEntries: () => [], getSessionFile: () => process.cwd() + "/" + sid + ".jsonl" },
  thinkingLevel: "medium", model: { id: "tiny", provider: "example" },
};
const handlers = new Map();
identity({ on(name, handler) { handlers.set(name, handler); } });
const emit = async (name, event) => await handlers.get(name)?.(event, ctx);
await emit("session_start", { reason: "startup" });
await emit("input", { text: "/skill:demo example", source: "interactive" });
const before = await emit("before_agent_start", { messageType: "user", prompt: "Expanded skill body", systemPrompt: "fixture" });
await emit("agent_start", {});
await emit("message_end", { message: { role: "user", content: "Expanded skill body" } });
await emit("tool_result", { toolName: "read", input: { path: "guide.md" }, isError: false, content: [{ type: "text", text: "tool output" }] });
await emit("tool_result", { toolName: "edit", input: { path: "failed.md" }, isError: true });
await emit("agent_end", { messages: [
  { role: "assistant", content: "Mid-turn preamble" },
  { role: "toolResult", content: "tool output" },
  { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "Final answer" }] },
] });
await emit("before_agent_start", { messageType: "custom", message: { role: "custom", customType: "botlake-mail", content: "Typed Mail body" }, systemPrompt: "fixture" });
await emit("agent_start", {});
await emit("agent_end", { messages: [{ role: "assistant", content: "Mail response" }] });
await emit("session_shutdown", { reason: "new" });
sid = "second-session";
await emit("session_start", { reason: "new" });
await emit("input", { text: "Unknown source submission" });
await emit("before_agent_start", { messageType: "user", prompt: "Unknown source submission", systemPrompt: "fixture" });
await emit("agent_end", { messages: [{ role: "assistant", content: "Second response" }] });
await emit("session_shutdown", { reason: "quit" });
process.stdout.write(JSON.stringify(before ?? {}));
`,
    );
    const env = { ...f.env, BL_RUN_REFERENCE: "pi-run:example-invocation" };
    const start = () =>
      z.object({ systemPrompt: z.string() }).parse(JSON.parse(run([driver], f.cwd, env, { mode })));
    expect(start().systemPrompt).toContain("Botlake identity");
    expect(await readdir(f.state)).toEqual([]);
    await f.enable();
    expect(start().systemPrompt).toContain("Botlake identity");

    const first = f.log("pi", "first-session");
    const records = await recordsAt(first);
    expect(records.map(({ event }) => event)).toEqual([
      "session_start",
      "prompt",
      "file",
      "reply",
      "reply",
      "session_end",
    ]);
    const promptId = z.uuid().parse(records[1]?.prompt_id);
    expect(records[1]).toMatchObject({
      session_id: "first-session",
      prompt_id: promptId,
      cwd: f.cwd,
      text: "/skill:demo example",
      model: "example/tiny",
      thinking_level: "medium",
      botlake: {
        managed: true,
        run_id: "pi-run",
        mode,
        source: "interactive",
        transcript_path: join(f.cwd, "first-session.jsonl"),
      },
    });
    expect(records[2]).toMatchObject({ tool: "Read", file_path: "guide.md", prompt_id: promptId });
    expect(records[3]).toMatchObject({ text: "Final answer", prompt_id: promptId });
    expect(records[4]).toMatchObject({
      text: "Mail response",
      prompt_id: null,
      botlake: { source: null },
    });
    expect(records[5]).toMatchObject({ reason: "new", prompt_id: promptId });
    expect((await stat(first)).mode & 0o777).toBe(0o600);
    const captured = await readFile(first, "utf8");
    expect(captured).not.toMatch(
      /Expanded skill body|tool output|Mid-turn preamble|private reasoning|Typed Mail body/u,
    );

    const second = await recordsAt(f.log("pi", "second-session"));
    expect(second.map(({ event }) => event)).toEqual([
      "session_start",
      "prompt",
      "reply",
      "session_end",
    ]);
    expect(second[1]).toMatchObject({
      text: "Unknown source submission",
      botlake: { managed: false, run_id: null, mode, source: null },
    });
    expect(second[1]?.prompt_id).not.toBe(promptId);
    expect(second[2]?.prompt_id).toBe(second[1]?.prompt_id);

    for (const child of ["PI_SUBAGENT", "PI_SUBAGENT_CHILD", "HARNESS_WINDOW_TITLE_CHILD"]) {
      run([driver], f.cwd, { ...env, [child]: "1" }, { mode });
      expect(await readFile(first, "utf8")).toBe(captured);
    }
  },
);

async function fixture(name: string) {
  const home = join(dir, name);
  const state = join(home, "state");
  const cwd = join(home, "project");
  await mkdir(state, { recursive: true });
  await mkdir(cwd);
  return {
    home,
    state,
    cwd,
    env: { HOME: home, XDG_STATE_HOME: state },
    log: (provider: string, session: string) =>
      join(state, `${provider}-dialogue`, `${session}.jsonl`),
    async enable(base = state) {
      await mkdir(join(base, "botlake"), { recursive: true });
      await writeFile(join(base, "botlake/dialogue.enabled"), "");
    },
  };
}

function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, input?: object): string {
  const result = Bun.spawnSync([process.execPath, ...argv], {
    cwd,
    env,
    stdin: input === undefined ? "ignore" : Buffer.from(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

async function recordsAt(log: string) {
  const lines = (await readFile(log, "utf8")).split("\n");
  expect(lines.pop()).toBe("");
  return lines.map((line) => row.parse(JSON.parse(line)));
}

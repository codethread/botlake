import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { sessionIdentity } from "@botlake/native-session";
import { z } from "zod";

import { source, system, type System } from "./fixtures/system.ts";

const hookOutput = z.object({
  hookSpecificOutput: z.object({ additionalContext: z.string() }).optional(),
  systemMessage: z.string().optional(),
});
// Long enough that only a deliberate stall, not a loaded host, runs out of time.
const unhurried = { BL_MAIL_PROMPT_MS: "8000" };

async function shim(path: string, body: string): Promise<void> {
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

/** A lake with Mail, the built plugin, and a `botlake` on PATH whose answers the test controls. */
async function mailHost(host: System) {
  const plugins = join(host.dir, "plugins");
  const build = Bun.spawn(["bun", join(source, "scripts/plugins.ts"), plugins], {
    env: host.env,
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await build.exited, await new Response(build.stderr).text()).toBe(0);
  const lake = await host.workspace("mail-outage", [
    "@botlake/extension-batteries",
    "@botlake/extension-mail",
  ]);
  await host.botlake(["lake", "start", "--workspace", lake]);

  const bin = join(host.dir, "shims");
  await mkdir(bin);
  const env = {
    ...host.env,
    BL_WORKSPACE: lake,
    BL_BIN: host.blBin,
    PATH: `${bin}:${host.env["PATH"] ?? ""}`,
  };
  return {
    lake,
    plugin: join(plugins, "botlake-mail"),
    env,
    botlake: (body: string) => shim(join(bin, "botlake"), body),
    async send(to: string, subject: string): Promise<void> {
      const input = JSON.stringify({ command: "send", to, subject, body: "Body" });
      await host.cli(["--workspace", lake, "--identity", "sender", "--input", input, "mail"]);
    },
    /** Run one hook as its host does: output counts only if the hook exits inside the limit. */
    async hook(
      event: Record<string, unknown>,
      overrides: Record<string, string> = {},
      limitMs?: number,
    ) {
      const child = Bun.spawn(["bun", join(plugins, "botlake-mail/hook.ts"), "claude"], {
        env: { ...env, ...overrides },
        stdin: new Blob([JSON.stringify({ cwd: lake, ...event })]),
        stdout: "pipe",
        stderr: "ignore",
        ...(limitMs === undefined ? {} : { timeout: limitMs, killSignal: "SIGKILL" }),
      });
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return code === 0 ? hookOutput.parse(JSON.parse(stdout)) : {};
    },
  };
}

test("a resumed session forgets its earlier Mail verdict when the new check fails", async () => {
  const host = await system();
  try {
    const mail = await mailHost(host);
    const real = JSON.stringify(host.botlakeBin);
    const start = { hook_event_name: "SessionStart", session_id: "resumed" };
    const tool = { hook_event_name: "PostToolUse", session_id: "resumed" };

    await mail.botlake(`exec ${real} "$@"`);
    const first = await mail.hook(start, unhurried);
    expect(first.hookSpecificOutput?.additionalContext).toContain("mail identity");

    await mail.botlake("echo lake is down >&2; exit 1");
    expect((await mail.hook(start, unhurried)).systemMessage).toContain("lake is down");

    // The lake comes back with a Mail this plugin cannot use.
    const downgrade = `const i = await Bun.stdin.json(); for (const e of i.extensions) e.version = "0.7.0"; console.log(JSON.stringify(i))`;
    await mail.botlake(`${real} "$@" | bun -e '${downgrade}'`);
    expect((await mail.hook(tool, unhurried)).systemMessage ?? "").toContain("runs Mail 0.7.0");
    expect(await mail.hook(tool, unhurried)).toEqual({});
  } finally {
    await host.close();
  }
}, 60000);

test("mail is not marked delivered by a hook its host stopped", async () => {
  const host = await system();
  try {
    const mail = await mailHost(host);
    const { hooks } = z
      .object({
        hooks: z.object({
          SessionStart: z.array(z.object({ hooks: z.array(z.object({ timeout: z.number() })) })),
        }),
      })
      .parse(await Bun.file(join(mail.plugin, ".claude-plugin/hooks.json")).json());
    const limitMs = (hooks.SessionStart[0]?.hooks[0]?.timeout ?? 0) * 1000;
    expect(limitMs).toBeGreaterThan(0);

    // Every answer is slow but in time; the lake records the receipt before its answer arrives.
    const bl = join(host.dir, "slow-bl");
    const real = JSON.stringify(host.blBin);
    await mail.botlake(`sleep 1.5; exec ${JSON.stringify(host.botlakeBin)} "$@"`);
    await shim(
      bl,
      `case "$*" in
  *'"command":"delivered"'*) ${real} "$@" >/dev/null; exec sleep 3;;
  *) sleep 1.5; exec ${real} "$@";;
esac`,
    );
    // The host's limit holds however long a single answer may take.
    for (const [session_id, prompt] of [
      ["slow-default", {}],
      ["slow-unhurried", unhurried],
    ] as const) {
      const subject = `Seen at least once in ${session_id}`;
      await mail.send(
        sessionIdentity({ provider: "claude", nativeSessionId: session_id }),
        subject,
      );
      const slow = await mail.hook(
        { hook_event_name: "SessionStart", session_id },
        { ...prompt, BL_BIN: bl },
        limitMs,
      );
      const calm = await mail.hook({ hook_event_name: "PostToolUse", session_id }, unhurried);
      const seen = [slow, calm].map((reply) => reply.hookSpecificOutput?.additionalContext ?? "");
      expect(seen.join("\n")).toContain(subject);
    }
  } finally {
    await host.close();
  }
}, 60000);

test("a headless Pi session hears of a Mail outage once and stops waiting on every hook", async () => {
  const host = await system();
  try {
    const mail = await mailHost(host);
    const identity = sessionIdentity({ provider: "pi", nativeSessionId: "pi-outage" });
    await mail.send(identity, "Sent during the outage");
    const checks = join(host.dir, "checks");
    const up = join(host.dir, "up");
    await mail.botlake(`echo check >> ${JSON.stringify(checks)}
[ -e ${JSON.stringify(up)} ] || { echo lake is down >&2; exit 1; }
exec ${JSON.stringify(host.botlakeBin)} "$@"`);

    const runner = join(host.dir, "pi-outage.ts");
    await Bun.write(
      runner,
      `import adapter from ${JSON.stringify(join(mail.plugin, "pi.ts"))};
const handlers: Record<string, Function> = {};
adapter({on(event: string, handler: Function) { handlers[event] = handler; }} as never);
// Print mode has no UI: only what hooks return reaches the session.
const ctx = {mode: "print", cwd: ${JSON.stringify(mail.lake)}, isIdle: () => false,
  ui: {notify() {}}, sessionManager: {getSessionId: () => "pi-outage"}};
const prompt = async () => {
  const sections: Record<string, string> = {};
  const result = await handlers.before_agent_start({systemPrompt: "base", systemPromptOptions: {sections}}, ctx);
  return {sections, result: result ?? null};
};
const tool = async () => (await handlers.tool_result({content: []}, ctx)) ?? null;
await handlers.session_start({}, ctx);
const outage = {prompts: [] as unknown[], tools: [] as unknown[]};
outage.prompts.push(await prompt());
for (let i = 0; i < 3; ++i) outage.tools.push(await tool());
outage.prompts.push(await prompt());
outage.tools.push(await tool());
const checks = (await Bun.file(${JSON.stringify(checks)}).text()).trim().split("\\n").length;
await Bun.write(${JSON.stringify(up)}, "");
const now = Date.now;
Date.now = () => now() + 60_000;
const recovered = {tool: await tool(), prompt: await prompt()};
console.log(JSON.stringify({outage, checks, recovered}));`,
    );
    const child = Bun.spawn(["bun", runner], {
      env: { ...mail.env, ...unhurried },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    const told = z.object({
      message: z.object({
        customType: z.literal("botlake-mail"),
        content: z.string(),
        display: z.literal(true),
      }),
    });
    const prompt = z.object({ sections: z.record(z.string(), z.string()), result: z.unknown() });
    const toolResult = z.object({ content: z.array(z.object({ text: z.string() })) });
    const {
      outage,
      checks: count,
      recovered,
    } = z
      .object({
        outage: z.object({ prompts: z.array(prompt), tools: z.array(z.unknown()) }),
        checks: z.number(),
        recovered: z.object({ tool: toolResult, prompt }),
      })
      .parse(JSON.parse(stdout));

    // Told once, by the first prompt; nothing else adds to the session during the outage.
    const [first, second] = outage.prompts;
    expect(told.parse(first?.result).message.content).toContain("Mail unavailable: lake is down");
    expect(second?.result).toBeNull();
    expect(outage.prompts.map(({ sections }) => sections)).toEqual([{}, {}]);
    expect(outage.tools).toEqual([null, null, null, null]);
    // Startup and the first prompt check; the hooks straight after them do not wait again.
    expect(count).toBe(2);
    expect(recovered.tool.content.map(({ text }) => text).join("\n")).toContain(
      "Sent during the outage",
    );
    expect(recovered.prompt.sections["botlake-mail"]).toContain(identity);
  } finally {
    await host.close();
  }
}, 60000);

import { expect, test } from "bun:test";
import { chmod, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { sessionIdentity } from "@botlake/native-session";
import { z } from "zod";

import { source, system, type System } from "./fixtures/system.ts";

const sent = z.compile(z.object({ id: z.string() }));
const hookOutput = z.compile(
  z.object({
    hookSpecificOutput: z
      .object({ hookEventName: z.string(), additionalContext: z.string() })
      .optional(),
    systemMessage: z.string().optional(),
  }),
);

const reportedLake = z.looseObject({
  extensions: z.array(z.looseObject({ name: z.string(), version: z.string().nullable() })),
});

async function writeShim(path: string, body: string) {
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

// Replay the already-published snapshot without running a second admin CLI inside the hook's
// deadline. Match the real command and canonical workspace, so discovery is still exercised.
async function captureLakeInfo(host: System, workspace: string) {
  return {
    path: await realpath(workspace),
    info: reportedLake.parse(await host.botlake(["lake", "info", "--workspace", workspace])),
  };
}

async function lakeInfoShim(
  dir: string,
  snapshots: Awaited<ReturnType<typeof captureLakeInfo>>[],
  options: { before?: string; legacy?: true } = {},
) {
  const cases: string[] = [];
  for (const [index, { path, info }] of snapshots.entries()) {
    const file = join(dir, `lake-info-${index}.json`);
    const extensions = options.legacy
      ? info.extensions.map((extension) => ({ ...extension, version: undefined }))
      : info.extensions;
    await Bun.write(file, JSON.stringify({ ...info, extensions }));
    cases.push(
      `  ${JSON.stringify(`lake:info:--workspace:${path}`)}) exec cat ${JSON.stringify(file)};;`,
    );
  }
  await writeShim(
    join(dir, "botlake"),
    `${options.before ?? ""}\ncase "$1:$2:$3:$4" in\n${cases.join("\n")}\n*) exit 1;;\nesac`,
  );
}

async function run(command: string[], env: Record<string, string | undefined>, stdin = "") {
  const child = Bun.spawn(command, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  await child.stdin.write(stdin);
  await child.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  return stdout;
}

test("built mail plugin notifies Claude, Codex and Pi root sessions", async () => {
  const host = await system();
  try {
    // Exercise the self-contained build users install, away from workspace node_modules.
    const marketplace = join(host.dir, "plugins");
    await run(["bun", join(source, "scripts/plugins.ts"), marketplace], host.env);
    const hook = join(marketplace, "botlake-mail/hook.ts");
    const piAdapter = join(marketplace, "botlake-mail/pi.ts");
    const lake = await host.workspace("mail-plugin", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-mail",
    ]);
    const plain = await host.workspace("no-mail", ["@botlake/extension-batteries"]);
    const outside = join(host.dir, "outside");
    await mkdir(outside);
    for (const workspace of [lake, plain]) {
      await run(["git", "init", "-q", workspace], host.env);
      await host.botlake(["lake", "start", "--workspace", workspace]);
    }
    const shims = join(host.dir, "shims");
    await mkdir(shims);
    await lakeInfoShim(
      shims,
      await Promise.all([lake, plain].map((path) => captureLakeInfo(host, path))),
    );
    // Direct sessions discover the lake from their working directory, as a global install would.
    const direct = {
      ...host.env,
      BL_WORKSPACE: undefined,
      PATH: `${shims}:${host.env["PATH"] ?? ""}`,
    };
    const subdir = join(lake, "src");
    await mkdir(subdir);

    async function send(to: string, subject: string): Promise<string> {
      const input = JSON.stringify({
        command: "send",
        to,
        subject,
        body: "Body stays behind the CLI",
      });
      return sent.parse(
        await host.cli(["--workspace", lake, "--identity", "sender", "--input", input, "mail"]),
      ).id;
    }
    async function status(id: string): Promise<unknown> {
      return z
        .object({ status: z.string() })
        .parse(await host.bl(lake, "mail", { command: "read", id })).status;
    }
    async function fire(
      provider: "claude" | "codex",
      event: Record<string, unknown>,
      env: Record<string, string | undefined> = direct,
    ) {
      return hookOutput.parse(
        JSON.parse(await run(["bun", hook, provider], env, JSON.stringify(event))),
      );
    }

    async function shim(name: string, body: string): Promise<Record<string, string | undefined>> {
      const path = join(shims, name);
      await writeShim(path, `${body}\nexec ${JSON.stringify(host.blBin)} "$@"`);
      return { ...direct, BL_BIN: path };
    }

    // Capture a real list reply for delivery assertions that need a responsive inbox.
    // Unmatched commands (including writing the receipt) still run the real CLI.
    async function captureInbox(name: string, identity: string) {
      const path = join(host.dir, `${name}-inbox.json`);
      await Bun.write(
        path,
        JSON.stringify(
          await host.bl(lake, "mail", {
            command: "list",
            to: identity,
            status: ["sent"],
            limit: 100,
          }),
        ),
      );
      return path;
    }
    async function responsiveInbox(name: string, identity: string) {
      const inbox = await captureInbox(name, identity);
      return shim(
        name,
        `case "$*" in *'"command":"list"'*) exec cat ${JSON.stringify(inbox)};; esac`,
      );
    }

    for (const provider of ["claude", "codex"] as const) {
      const session = `${provider}-root`;
      const identity = sessionIdentity({ provider, nativeSessionId: session });
      const waiting = await send(identity, `Before ${provider} start`);
      const responsive = await responsiveInbox(`${provider}-startup`, identity);
      const startup = await fire(
        provider,
        { hook_event_name: "SessionStart", session_id: session, cwd: subdir },
        responsive,
      );
      expect(startup.hookSpecificOutput?.hookEventName, JSON.stringify(startup)).toBe(
        "SessionStart",
      );
      expect(startup.hookSpecificOutput?.additionalContext).toContain(
        `Your Botlake mail identity is ${identity}`,
      );
      expect(startup.hookSpecificOutput?.additionalContext).toContain(`Before ${provider} start`);
      expect(startup.hookSpecificOutput?.additionalContext).not.toContain("BL_WORKSPACE");
      expect(startup.hookSpecificOutput?.additionalContext).not.toContain("Body stays");
      expect(await status(waiting)).toBe("delivered");

      const idle = { hook_event_name: "PostToolUse", session_id: session, cwd: subdir };
      expect(await fire(provider, idle)).toEqual({});
      const arrived = await send(identity, `During ${provider} tools`);
      // Native subagents share the root session ID but never consume its mail.
      expect(await fire(provider, { ...idle, agent_id: "child" })).toEqual({});
      expect(await status(arrived)).toBe("sent");
      // Exercise the live inbox, then a separate tool event with a known-responsive inbox.
      // A busy first event may defer mail, but exactly one event must announce it.
      const live = await fire(provider, idle);
      const next = await fire(
        provider,
        idle,
        await responsiveInbox(`${provider}-next-tool`, identity),
      );
      const notices = [live, next].flatMap((result) => result.hookSpecificOutput ?? []);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.hookEventName).toBe("PostToolUse");
      expect(notices[0]?.additionalContext).toContain(`During ${provider} tools`);
      expect(await status(arrived)).toBe("delivered");
    }

    // Managed runs inherit BL_WORKSPACE and may work outside the lake.
    const managed = await fire(
      "claude",
      { hook_event_name: "SessionStart", session_id: "managed", cwd: outside },
      { ...direct, BL_WORKSPACE: lake },
    );
    expect(managed.hookSpecificOutput?.additionalContext).toContain('--workspace "$BL_WORKSPACE"');

    // Outside a lake, or in a lake without Mail, the plugin stays silent.
    for (const cwd of [outside, plain])
      for (const hook_event_name of ["SessionStart", "PostToolUse"])
        expect(await fire("claude", { hook_event_name, session_id: "quiet", cwd })).toEqual({});

    // Claude's idle hooks module ships as source beside the bundled hook it drives. Its checks
    // leave mail eligible until the woken turn's handoff is recorded.
    expect(
      await Bun.file(join(marketplace, "botlake-mail/.claude-plugin/hooks.json")).json(),
    ).toMatchObject({ modules: ["../claude.ts"] });
    expect(await Bun.file(join(marketplace, "botlake-mail/claude.ts")).exists()).toBe(true);
    const idleIdentity = sessionIdentity({ provider: "claude", nativeSessionId: "claude-idle" });
    const idleReply = z.object({ ids: z.array(z.string()), notice: z.string() });
    async function idleHook(
      event: Record<string, unknown>,
      cwd = subdir,
      env: Record<string, string | undefined> = direct,
    ): Promise<unknown> {
      const input = { session_id: "claude-idle", cwd, ...event };
      return JSON.parse(await run(["bun", hook, "claude"], env, JSON.stringify(input)));
    }
    const turnEndedAt = Date.now();
    const deadline = { hook_event_name: "IdleMailDeadline", turnEndedAt };
    const claudeWindow = join(shims, "claude-window.json");
    await Bun.write(
      claudeWindow,
      JSON.stringify(await host.bl(lake, "mail", { command: "idle-window", provider: "claude" })),
    );
    const windowReply = await shim(
      "claude-window",
      `case "$*" in *'"command":"idle-window"'*) exec cat ${JSON.stringify(claudeWindow)};; esac`,
    );
    const { expiresAt } = z
      .object({ expiresAt: z.number() })
      .parse(await idleHook(deadline, subdir, windowReply));
    expect(expiresAt).toBe(turnEndedAt + 300_000);
    const held = { hook_event_name: "IdleMail", expiresAt };
    // A held wait answers when the mail is sent, not on a polling interval.
    const parked = idleHook(held);
    await Bun.sleep(1500);
    const idleMail = await send(idleIdentity, "While Claude idles");
    const woken = idleReply.parse(await parked);
    expect(woken.ids).toEqual([idleMail]);
    expect(woken.notice).toContain("While Claude idles");
    expect(woken.notice).not.toContain("Body stays");
    expect(await status(idleMail)).toBe("sent");
    expect(idleReply.parse(await idleHook(held)).ids).toEqual([idleMail]);

    const expired = { ...held, expiresAt: turnEndedAt };
    expect(await idleHook(expired)).toEqual({ ids: [], notice: "" });
    expect(await status(idleMail)).toBe("sent");

    // A lake too busy to answer is not an outage: tool results stay quiet and the mod retries.
    const stalled = await shim("stalled-bl", "exec sleep 4");
    const deferredSession = "claude-deferred";
    const deferredIdentity = sessionIdentity({
      provider: "claude",
      nativeSessionId: deferredSession,
    });
    const deferredSubject = "Deferred until the next tool";
    const deferredMail = await send(deferredIdentity, deferredSubject);
    const deferred = { session_id: deferredSession, cwd: subdir };
    const busyStartup = await fire(
      "claude",
      { ...deferred, hook_event_name: "SessionStart" },
      stalled,
    );
    expect(busyStartup.hookSpecificOutput?.hookEventName, JSON.stringify(busyStartup)).toBe(
      "SessionStart",
    );
    expect(busyStartup.hookSpecificOutput?.additionalContext).toContain(
      `Your Botlake mail identity is ${deferredIdentity}`,
    );
    expect(busyStartup.hookSpecificOutput?.additionalContext).not.toContain(deferredSubject);
    expect(await status(deferredMail)).toBe("sent");
    const deferredNotice = await fire(
      "claude",
      { ...deferred, hook_event_name: "PostToolUse" },
      await responsiveInbox("claude-deferred", deferredIdentity),
    );
    expect(deferredNotice.hookSpecificOutput?.additionalContext).toContain(deferredSubject);
    expect(await status(deferredMail)).toBe("delivered");
    expect(await idleHook(deadline, subdir, stalled)).toEqual({ busy: true });
    expect(
      await fire(
        "claude",
        { hook_event_name: "PostToolUse", session_id: "claude-idle", cwd: subdir },
        stalled,
      ),
    ).toEqual({});
    expect(await status(idleMail)).toBe("sent");

    expect(await idleHook({ hook_event_name: "IdleMailDelivered", ids: [idleMail] })).toEqual({});
    expect(await status(idleMail)).toBe("delivered");
    // Without Mail the module stops.
    for (const cwd of [outside, plain])
      expect(await idleHook(deadline, cwd)).toEqual({ inactive: true, notice: "" });

    const piSession = "pi-root";
    const piIdentity = sessionIdentity({ provider: "pi", nativeSessionId: piSession });
    const piMail = await send(piIdentity, "For Pi");
    const runner = join(host.dir, "pi-runner.ts");
    await Bun.write(
      runner,
      `import adapter from ${JSON.stringify(piAdapter)};
const handlers: Record<string, Function> = {};
adapter({on(event: string, handler: Function) { handlers[event] = handler; }} as never);
const results: Record<string, unknown> = {};
for (const cwd of ${JSON.stringify([plain, subdir])}) {
  const ctx = {mode: "rpc", cwd, sessionManager: {getSessionId: () => ${JSON.stringify(piSession)}}};
  await handlers.session_start({}, ctx);
  const sections: Record<string, string> = {botlake: "identity"};
  await handlers.before_agent_start({systemPrompt: "base", systemPromptOptions: {sections}}, ctx);
  results[cwd] = {sections, tool: await handlers.tool_result({content: [{type: "text", text: "ok"}]}, ctx)};
}
console.log(JSON.stringify(results));`,
    );
    const piOutput = z.record(
      z.string(),
      z.object({
        sections: z.record(z.string(), z.string()),
        tool: z.object({ content: z.array(z.object({ text: z.string() })) }).optional(),
      }),
    );
    const pi = piOutput.parse(
      JSON.parse(await run(["bun", runner], await responsiveInbox("pi-first", piIdentity))),
    );
    expect(pi[plain]).toEqual({ sections: { botlake: "identity" } });
    expect(pi[subdir]?.sections["botlake"]).toBe("identity");
    expect(pi[subdir]?.sections["botlake-mail"]).toContain(piIdentity);
    expect(pi[subdir]?.tool?.content[0]?.text).toBe("ok");
    expect(pi[subdir]?.tool?.content[1]?.text).toContain("For Pi");
    expect(await status(piMail)).toBe("delivered");

    // A supported RPC session must gain its mailbox on the next hook after a busy version check.
    const busyAdminDir = join(shims, "busy-admin");
    await mkdir(busyAdminDir);
    const busyAdmin = join(busyAdminDir, "botlake");
    const attempted = join(busyAdminDir, "attempted");
    await writeShim(
      busyAdmin,
      `case "$*" in
  *${JSON.stringify(lake.split("/").at(-1))}*)
    if [ ! -f ${JSON.stringify(attempted)} ]; then
      touch ${JSON.stringify(attempted)}
      exec sleep 4
    fi;;
esac
exec ${JSON.stringify(join(shims, "botlake"))} "$@"`,
    );
    const recoveredMail = await send(piIdentity, "For Pi after a busy startup");
    const recovered = piOutput.parse(
      JSON.parse(
        await run(["bun", runner], {
          ...(await responsiveInbox("pi-recovery", piIdentity)),
          PATH: `${busyAdminDir}:${direct.PATH}`,
        }),
      ),
    )[subdir];
    expect(await Bun.file(attempted).exists()).toBe(true);
    expect(recovered?.sections["botlake-mail"]).toContain(piIdentity);
    expect(recovered?.tool?.content[1]?.text).toContain("For Pi after a busy startup");
    expect(await status(recoveredMail)).toBe("delivered");

    // The TUI receives one native turn trigger without any tool call. A tool result fired
    // by that turn must wait for the idle handoff receipt, not announce the same batch.
    const waiting = await send(piIdentity, "Wake the terminal");
    const repoll = join(shims, "repoll");
    const release = join(shims, "release");
    const delivered = join(shims, "delivered");
    const tuiInbox = await captureInbox("pi-idle", piIdentity);
    const piWindow = join(shims, "pi-window.json");
    await Bun.write(
      piWindow,
      JSON.stringify(await host.bl(lake, "mail", { command: "idle-window", provider: "pi" })),
    );
    const pauseRepoll = await shim(
      "pause-repoll",
      `case "$*" in
        *'"command":"idle-window"'*) exec cat ${JSON.stringify(piWindow)};;
        *'"command":"delivered"'*) touch ${JSON.stringify(delivered)};;
        *'"command":"wait"'*) touch "${repoll}.armed";;
        *'"command":"list"'*)
          if [ -e "${repoll}.armed" ] && [ ! -e "${release}" ]; then
            touch "${repoll}"
            while [ ! -e "${release}" ]; do sleep 0.02; done
          fi
          if [ ! -e ${JSON.stringify(delivered)} ]; then
            exec cat ${JSON.stringify(tuiInbox)}
          fi;;
      esac`,
    );
    await Bun.write(
      runner,
      `import adapter from ${JSON.stringify(piAdapter)};
const handlers = {};
const ctx = {mode: "tui", cwd: ${JSON.stringify(subdir)}, isIdle: () => true,
  sessionManager: {getSessionId: () => ${JSON.stringify(piSession)}}};
const received = Promise.withResolvers();
let wakes = 0;
let offset = 0;
const now = Date.now;
Date.now = () => now() + offset;
const repoll = ${JSON.stringify(repoll)};
const repollArmed = Bun.file(${JSON.stringify(`${repoll}.armed`)});
const release = ${JSON.stringify(release)};
const complete = {messages: [{role: "assistant", stopReason: "stop"}]};
adapter({on(event, handler) { handlers[event] = handler; }, sendMessage(message, options) {
  wakes++;
  handlers.agent_start({}, ctx);
  const tool = handlers.tool_result({content: []}, ctx);
  received.resolve(Promise.resolve(tool).then(result => ({message, options, tool: result})));
}});
try {
  await handlers.session_start({}, ctx);
  // Resuming a session, or ending a run with no model answer, must not open a window.
  handlers.agent_start({}, ctx);
  handlers.agent_end({messages: [{role: "assistant", stopReason: "aborted"}]}, ctx);
  await Bun.sleep(5250);
  if (wakes !== 0 || await repollArmed.exists()) throw new Error("Wait started before a completed turn");
  handlers.agent_start({}, ctx);
  handlers.agent_end(complete, ctx);
  for (let i = 0; !(await Bun.file(repoll).exists()); ++i) {
    if (i === 250) throw new Error("Did not repoll after the held wait");
    await Bun.sleep(20);
  }
  // Expire after the wait answered but while the final poll is still in flight.
  offset = 301000;
  await Bun.write(release, "");
  await Bun.sleep(500);
  if (wakes !== 0) throw new Error("Handed off a poll that crossed the deadline");
  offset = 0;
  handlers.agent_start({}, ctx);
  handlers.agent_end(complete, ctx);
  const timeout = setTimeout(() => received.reject(new Error("No idle mail turn")), 8000);
  try {
    console.log(JSON.stringify(await received.promise));
  } finally {
    clearTimeout(timeout);
  }
} finally {
  handlers.session_shutdown({}, ctx);
  await Bun.write(release, "");
}`,
    );
    const handoff = z
      .object({
        message: z.object({
          customType: z.literal("botlake-mail"),
          content: z.string(),
          display: z.literal(true),
        }),
        options: z.object({ triggerTurn: z.literal(true) }),
        tool: z.object({ content: z.array(z.unknown()).length(0) }),
      })
      .parse(JSON.parse(await run(["bun", runner], pauseRepoll)));
    expect(handoff.message.content).toContain("Wake the terminal");
    expect(handoff.message.content).not.toContain("Body stays");
    expect(await status(waiting)).toBe("delivered");
  } finally {
    await host.close();
  }
}, 60000);

test("built mail plugin stays off for the session in lakes whose Mail is too old", async () => {
  const host = await system();
  try {
    const marketplace = join(host.dir, "plugins");
    await run(["bun", join(source, "scripts/plugins.ts"), marketplace], host.env);
    const hook = join(marketplace, "botlake-mail/hook.ts");
    const piAdapter = join(marketplace, "botlake-mail/pi.ts");
    const minimum = "0.7.4";
    const { version: current } = z
      .object({ version: z.string() })
      .parse(await Bun.file(join(source, "extensions/mail/package.json")).json());

    // A Mail package from before idle-window, identified only by its package version.
    async function lakeWithMail(name: string, version: string): Promise<string> {
      const path = await host.workspace(name, ["./old-mail/index.ts"]);
      await Bun.write(
        join(path, "old-mail/package.json"),
        JSON.stringify({ name: "old-mail", version, type: "module" }),
      );
      await Bun.write(
        join(path, "old-mail/index.ts"),
        `export default {name: "mail", source: import.meta.url, activate() {}};`,
      );
      return path;
    }
    const old = await lakeWithMail("old", "0.7.0");
    const legacy = await lakeWithMail("legacy", "0.7.3");
    const supported = await host.workspace("supported", [
      "@botlake/extension-batteries",
      "@botlake/extension-mail",
    ]);
    for (const workspace of [old, legacy, supported]) {
      await run(["git", "init", "-q", workspace], host.env);
      await host.botlake(["lake", "start", "--workspace", workspace]);
    }

    // Lake info reports each extension's package version.
    const supportedInfo = await captureLakeInfo(host, supported);
    expect(
      supportedInfo.info.extensions.find((extension) => extension.name === "mail")?.version,
    ).toBe(current);

    // Count lake info and bl calls. The legacy shim hides extension versions, as older lakes do;
    // the plugin must read the actual Mail package.json named in that startup snapshot.
    const shims = join(host.dir, "shims");
    const legacyShims = join(host.dir, "legacy-shims");
    await mkdir(shims);
    await mkdir(legacyShims);
    const calls = join(host.dir, "calls");
    const busyOnce = join(host.dir, "busy-once");
    const before = `echo botlake >> ${JSON.stringify(calls)}
if [ -f ${JSON.stringify(busyOnce)} ]; then
  rm ${JSON.stringify(busyOnce)}
  exec sleep 4
fi`;
    await lakeInfoShim(shims, [await captureLakeInfo(host, old), supportedInfo], { before });
    await lakeInfoShim(legacyShims, [await captureLakeInfo(host, legacy), supportedInfo], {
      before,
      legacy: true,
    });
    const window = join(shims, "window.json");
    await Bun.write(
      window,
      JSON.stringify(
        await host.bl(supported, "mail", { command: "idle-window", provider: "claude" }),
      ),
    );
    await writeShim(
      join(shims, "bl"),
      `echo "bl $*" >> ${JSON.stringify(calls)}
case "$*" in *'"command":"idle-window"'*) exec cat ${JSON.stringify(window)};; esac
exec ${JSON.stringify(host.blBin)} "$@"`,
    );
    const counted = (dir: string) => ({
      ...host.env,
      BL_WORKSPACE: undefined,
      BL_BIN: join(shims, "bl"),
      PATH: `${dir}:${host.env["PATH"] ?? ""}`,
    });
    async function drain(): Promise<string[]> {
      const file = Bun.file(calls);
      if (!(await file.exists())) return [];
      const lines = (await file.text()).trim().split("\n");
      await file.delete();
      return lines;
    }
    async function fire(
      provider: string,
      session: string,
      cwd: string,
      event: Record<string, unknown>,
      env: Record<string, string | undefined>,
    ): Promise<unknown> {
      const input = { session_id: session, cwd, ...event };
      return JSON.parse(await run(["bun", hook, provider], env, JSON.stringify(input)));
    }
    const notice = (lake: string, version: string) =>
      `Botlake mail is off for this session: lake ${lake.split("/").at(-1)} runs Mail ${version}, this plugin needs ${minimum} or later. Upgrade the lake's @botlake packages, then run: botlake lake restart --workspace ${lake}`;

    for (const [lake, version, dir] of [
      [old, "0.7.0", shims],
      [legacy, "0.7.3", legacyShims],
    ] as const) {
      const path = await realpath(lake);
      for (const provider of ["claude", "codex"]) {
        const session = `${provider}-${version}`;
        const env = counted(dir);
        // One line at startup, then silence: no further lake calls, no retries.
        expect(
          await fire(provider, session, lake, { hook_event_name: "SessionStart" }, env),
        ).toEqual({ systemMessage: notice(path, version) });
        for (const hook_event_name of ["PostToolUse", "PostToolUseFailure"])
          expect(await fire(provider, session, lake, { hook_event_name }, env)).toEqual({});
        const deadline = { hook_event_name: "IdleMailDeadline", turnEndedAt: Date.now() };
        expect(await fire(provider, session, lake, deadline, env)).toEqual({
          inactive: true,
          notice: "",
        });
        expect(await drain()).toEqual(["botlake"]);
      }
      // A session first seen after startup (for example after a plugin update) checks once and
      // hands the line to the Claude idle module to show.
      const late = { hook_event_name: "IdleMailDeadline", turnEndedAt: Date.now() };
      expect(await fire("claude", `late-${version}`, lake, late, counted(dir))).toEqual({
        inactive: true,
        notice: notice(path, version),
      });
      expect(await fire("claude", `late-${version}`, lake, late, counted(dir))).toEqual({
        inactive: true,
        notice: "",
      });
      expect(await drain()).toEqual(["botlake"]);

      // Pi notifies once and never registers the mailbox.
      const runner = join(host.dir, "pi-old.ts");
      await Bun.write(
        runner,
        `import adapter from ${JSON.stringify(piAdapter)};
const handlers: Record<string, Function> = {};
const notices: string[] = [];
const notified = Promise.withResolvers<void>();
adapter({on(event: string, handler: Function) { handlers[event] = handler; }} as never);
const ctx = {mode: "tui", cwd: ${JSON.stringify(lake)}, isIdle: () => true,
  ui: {notify: (text: string) => { notices.push(text); notified.resolve(); }}, sessionManager: {getSessionId: () => "pi-old"}};
await handlers.session_start({}, ctx);
const sections: Record<string, string> = {};
await handlers.before_agent_start({systemPrompt: "base", systemPromptOptions: {sections}}, ctx);
const tool = await handlers.tool_result({content: []}, ctx);
handlers.agent_end({messages: [{role: "assistant", stopReason: "stop"}]}, ctx);
await notified.promise;
handlers.session_shutdown({}, ctx);
console.log(JSON.stringify({notices, sections, tool: tool ?? null}));`,
      );
      const inactive = { notices: [notice(path, version)], sections: {}, tool: null };
      expect(JSON.parse(await run(["bun", runner], counted(dir)))).toEqual(inactive);
      expect(await drain()).toEqual(["botlake"]);
      if (dir === shims) {
        // If the initial version read is busy, don't advertise or poll an unverified mailbox.
        // The first later hook to get a version response identifies the outdated lake.
        await Bun.write(busyOnce, "");
        expect(JSON.parse(await run(["bun", runner], counted(dir)))).toEqual(inactive);
        expect(await drain()).toEqual(["botlake", "botlake"]);
      }
    }

    // A supported lake, with or without reported extension versions, keeps Mail active.
    for (const dir of [shims, legacyShims]) {
      const session = `supported-${dir === shims ? "current" : "legacy"}`;
      const startup = await fire(
        "claude",
        session,
        supported,
        { hook_event_name: "SessionStart" },
        counted(dir),
      );
      expect(hookOutput.parse(startup).hookSpecificOutput?.additionalContext).toContain(
        "mail identity",
      );
      const deadline = { hook_event_name: "IdleMailDeadline", turnEndedAt: Date.now() };
      z.object({ expiresAt: z.number() }).parse(
        await fire("claude", session, supported, deadline, counted(dir)),
      );
      const lines = await drain();
      expect(lines.filter((line) => line === "botlake")).toHaveLength(1);
      expect(lines.some((line) => line.includes('"command":"idle-window"'))).toBe(true);
    }
  } finally {
    await host.close();
  }
}, 60000);

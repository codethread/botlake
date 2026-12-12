// What is measured, per plugin. A group is one kind of fresh process; it yields a figure for every
// surface it covers, so surfaces that share a process share its samples.
//
// The no-peer groups touch no lake: Claude and Codex run the built hooks.json PostToolUse command
// on an event from a subagent, which every plugin answers without I/O; Pi and Paseo hosts import
// the plugin against a stub. The active groups use the disposable lake with a real session and
// a seeded operation: setup is outside the timed interval and the route's result is asserted.
import { join } from "node:path";

import { sessionIdentity } from "@botlake/native-session";
import { z } from "zod";

import type { Lake } from "./lake.ts";
import { Invalid, spawn } from "./process.ts";
import type { PluginName, Variant } from "./receipt.ts";

const probe = join(import.meta.dir, "probe.ts");
const bun = process.execPath;
const watchdogMs = 30_000;
const subagentEvent = {
  hook_event_name: "PostToolUse",
  session_id: "plugin-startup",
  cwd: "/",
  // A native subagent shares its caller's session, so every plugin answers it without I/O.
  agent_id: "plugin-startup-subagent",
};
const hookManifest = z.object({
  hooks: z.object({
    PostToolUse: z
      .array(z.object({ hooks: z.array(z.object({ command: z.string() })).min(1) }))
      .min(1),
  }),
});
const noPeerFigures = z.object({
  registrationMs: z.number(),
  warmDispatchMs: z.number(),
  registered: z.string(),
  reply: z.string(),
});
const activeFigures = z.object({ activeMs: z.number(), output: z.string() });

/** Where one variant's plugins live: bundles for Claude, Codex and Pi, a checkout for Paseo. */
export interface Tree {
  checkout: string;
  /** Output of that checkout's own scripts/plugins.ts. */
  bundles: string;
}
export type Trees = Record<Variant, Tree>;

export interface Context {
  trees: Trees;
  lake: Lake;
  /** A quiet environment for processes that must not see a lake. */
  quiet: Record<string, string>;
}

export interface Group {
  surfaces: { name: string; measures: string }[];
  fixture: string;
  /** What each variant ran, and the file whose bytes are reported. */
  subject: Record<Variant, string>;
  file: Record<Variant, string>;
  run(variant: Variant): Promise<{ ms: Record<string, number>; outputs: Record<string, string> }>;
}

const perVariant = <T>(make: (variant: Variant) => T): Record<Variant, T> => ({
  baseline: make("baseline"),
  candidate: make("candidate"),
  control: make("control"),
});

/** The shipped PostToolUse command of a provider, read from the built manifest. */
async function hookArgv(tree: Tree, plugin: PluginName, provider: "claude" | "codex") {
  const directory = join(tree.bundles, `botlake-${plugin}`);
  const manifest = hookManifest.parse(
    await Bun.file(join(directory, `.${provider}-plugin/hooks.json`)).json(),
  );
  const command = manifest.hooks.PostToolUse[0]?.hooks[0]?.command;
  const shape = /^bun "\$\{(?:CLAUDE_)?PLUGIN_ROOT\}\/hook\.ts" (claude|codex)$/u.exec(
    command ?? "",
  );
  if (shape?.[1] !== provider)
    throw new Invalid(`${plugin} ${provider} PostToolUse command has an unknown shape: ${command}`);
  return [bun, join(directory, "hook.ts"), provider];
}

const hookArgvs = async (trees: Trees, plugin: PluginName, provider: "claude" | "codex") => ({
  baseline: await hookArgv(trees.baseline, plugin, provider),
  candidate: await hookArgv(trees.candidate, plugin, provider),
  control: await hookArgv(trees.control, plugin, provider),
});

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Invalid(`${what} is missing`);
  return value;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Invalid(`${what} printed non-JSON: ${text.slice(0, 200)}`);
  }
}

function silent(stderr: string, what: string): void {
  if (stderr !== "") throw new Invalid(`${what} wrote to stderr: ${stderr.slice(0, 300)}`);
}

async function noPeerHook(
  context: Context,
  plugin: PluginName,
  provider: "claude" | "codex",
): Promise<Group> {
  const argv = await hookArgvs(context.trees, plugin, provider);
  const name = `${provider}-hook`;
  return {
    surfaces: [
      {
        name,
        measures: "wall time from spawn to exit, with stdout read, of the built PostToolUse hook",
      },
    ],
    fixture: JSON.stringify(subagentEvent),
    subject: perVariant((variant) => argv[variant].join(" ")),
    file: perVariant((variant) => required(argv[variant][1], "hook file")),
    async run(variant) {
      const result = await spawn(argv[variant], {
        cwd: "/",
        env: context.quiet,
        stdin: JSON.stringify(subagentEvent),
        watchdogMs,
      });
      silent(result.stderr, `${plugin} ${name}`);
      const output = JSON.stringify(parseJson(result.stdout, `${plugin} ${name}`));
      return { ms: { [name]: result.ms }, outputs: { [name]: output } };
    },
  };
}

const piFile = (tree: Tree, plugin: PluginName) => join(tree.bundles, `botlake-${plugin}`, "pi.ts");
const paseoFile = (tree: Tree, plugin: PluginName) =>
  join(tree.checkout, "plugins", plugin, "index.server.ts");

const probeSubject = (file: string, kind: string) => `${bun} ${probe} ${file} ${kind}`;

function noPeerHost(context: Context, plugin: PluginName, host: "pi" | "paseo"): Group {
  const kind =
    host === "pi" ? `pi-${plugin}` : plugin === "paseo" ? "paseo-identity" : "paseo-mail";
  const file = perVariant((variant) =>
    host === "pi"
      ? piFile(context.trees[variant], plugin)
      : paseoFile(context.trees[variant], plugin),
  );
  const registration = `${host}-registration`;
  const dispatch = `${host}-warm-dispatch`;
  return {
    surfaces: [
      {
        name: registration,
        measures: "in a fresh process, import the plugin and register it with a stub host",
      },
      {
        name: dispatch,
        measures: "in that process, mean of 50 calls of an ignored event after one discarded call",
      },
    ],
    fixture: kind,
    subject: perVariant((variant) => probeSubject(file[variant], kind)),
    file,
    async run(variant) {
      const result = await spawn([bun, probe, file[variant], kind], {
        cwd: "/",
        env: context.quiet,
        watchdogMs,
      });
      silent(result.stderr, `${kind} probe`);
      const figures = noPeerFigures.parse(parseJson(result.stdout, `${kind} probe`));
      return {
        ms: { [registration]: figures.registrationMs, [dispatch]: figures.warmDispatchMs },
        outputs: { [registration]: figures.registered, [dispatch]: figures.reply },
      };
    },
  };
}

let sequence = 0;
const unique = (prefix: string) => `${prefix}-${++sequence}`;

/** Register a native session through the baseline identity hook, as a real session start does. */
async function registerSession(context: Context, provider: "claude" | "codex", session: string) {
  const [, hook] = await hookArgv(context.trees.baseline, "identity", provider);
  await spawn([bun, required(hook, "identity hook"), provider], {
    cwd: "/",
    env: context.lake.env,
    stdin: JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: session,
      cwd: context.lake.cwd,
      source: "startup",
    }),
    watchdogMs,
  });
  const identity = sessionIdentity({ provider, nativeSessionId: session });
  if ((await context.lake.registration(provider, session))?.identity !== identity)
    throw new Invalid(`the lake did not register ${provider} session ${session}`);
  return identity;
}

async function activeHook(
  context: Context,
  plugin: "identity" | "mail",
  provider: "claude" | "codex",
): Promise<Group> {
  const argv = await hookArgvs(context.trees, plugin, provider);
  const name = `${provider}-active-hook`;
  const session = perVariant((variant) => `active-${plugin}-${provider}-${variant}`);
  const prepared = new Set<Variant>();
  const event = (variant: Variant, fields: object) =>
    JSON.stringify({ session_id: session[variant], cwd: context.lake.cwd, ...fields });
  const hook = (variant: Variant, stdin: string) =>
    spawn(argv[variant], { cwd: "/", env: context.lake.env, stdin, watchdogMs });
  return {
    surfaces: [
      {
        name,
        measures:
          plugin === "identity"
            ? "wall time of the built hook on a root session's tool event, registering it in the lake"
            : "wall time of the built hook on a root session's tool event, delivering seeded mail from the lake",
      },
    ],
    fixture: `root session PostToolUse in a disposable lake`,
    subject: perVariant((variant) => argv[variant].join(" ")),
    file: perVariant((variant) => required(argv[variant][1], "hook file")),
    async run(variant) {
      const id = sessionIdentity({ provider, nativeSessionId: session[variant] });
      if (!prepared.has(variant)) {
        // Setup, outside every timed sample: the session starts, as it would before any tool runs.
        await hook(variant, event(variant, { hook_event_name: "SessionStart", source: "startup" }));
        if (
          plugin === "identity" &&
          (await context.lake.registration(provider, session[variant]))?.identity !== id
        )
          throw new Invalid(`the lake did not register ${provider} session ${session[variant]}`);
        prepared.add(variant);
      }
      const subject = unique("plugin-startup notice");
      if (plugin === "mail") await context.lake.send(id, subject);
      const before = Date.now();
      const result = await hook(
        variant,
        event(variant, {
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: "true" },
          tool_use_id: unique("tool"),
        }),
      );
      silent(result.stderr, `${plugin} ${name}`);
      const output = parseJson(result.stdout, `${plugin} ${name}`);
      const notice = JSON.stringify(output).includes(subject);
      if (plugin === "mail" ? !notice : JSON.stringify(output) !== "{}")
        throw new Invalid(`${plugin} ${name} gave the wrong route result: ${result.stdout}`);
      // The clock is stopped. Identity answers `{}` whether or not it did its work, so the route's
      // result is what the lake recorded for this very event, after the session start before it.
      if (plugin === "identity") {
        const recorded = await context.lake.registration(provider, session[variant]);
        if (recorded?.nativeEvent !== "PostToolUse" || recorded.observedAt < before)
          throw new Invalid(
            `${plugin} ${name} did not record the timed PostToolUse: ${JSON.stringify(recorded)}`,
          );
      }
      return {
        ms: { [name]: result.ms },
        outputs: {
          [name]: plugin === "mail" ? "notice delivered" : "{} and the lake recorded PostToolUse",
        },
      };
    },
  };
}

function activePi(context: Context, plugin: "identity" | "mail"): Group {
  const name = plugin === "identity" ? "pi-active-session-start" : "pi-active-tool-result";
  const kind = `active-pi-${plugin}`;
  const file = perVariant((variant) => piFile(context.trees[variant], plugin));
  return {
    surfaces: [
      {
        name,
        measures:
          plugin === "identity"
            ? "in a fresh process, the extension's session_start against the disposable lake"
            : "in a fresh process with an open session, the extension's tool_result delivering seeded mail",
      },
    ],
    fixture: "pi session in a disposable lake",
    subject: perVariant((variant) => probeSubject(file[variant], kind)),
    file,
    async run(variant) {
      const sessionId = unique(`pi-${variant}`);
      const identity = sessionIdentity({ provider: "pi", nativeSessionId: sessionId });
      const subject = unique("plugin-startup notice");
      const config = {
        cwd: context.lake.cwd,
        provider: "pi",
        sessionId,
        identity,
        subject,
        sendCommand: context.lake.sendCommand(identity, subject),
      };
      const result = await spawn([bun, probe, file[variant], kind, JSON.stringify(config)], {
        cwd: "/",
        env: context.lake.env,
        watchdogMs,
      });
      silent(result.stderr, `${kind} probe`);
      const figures = activeFigures.parse(parseJson(result.stdout, `${kind} probe`));
      if (
        plugin === "identity" &&
        (await context.lake.registration("pi", sessionId))?.identity !== identity
      )
        throw new Invalid(`the lake did not register pi session ${sessionId}`);
      return { ms: { [name]: figures.activeMs }, outputs: { [name]: figures.output } };
    },
  };
}

function activePaseo(context: Context, plugin: "paseo" | "paseo-mail"): Group {
  const name = plugin === "paseo" ? "paseo-active-lookup" : "paseo-active-turn-after";
  const kind = plugin === "paseo" ? "active-paseo-identity" : "active-paseo-mail";
  const file = perVariant((variant) => paseoFile(context.trees[variant], plugin));
  let shared: Promise<string> | undefined;
  return {
    surfaces: [
      {
        name,
        measures:
          plugin === "paseo"
            ? "in a fresh process, the lookup handler resolving a registered session through the disposable lake"
            : "in a fresh process, the idle-wake hook after a turn, until it sends seeded mail to the agent",
      },
    ],
    fixture: "claude session registered in a disposable lake",
    subject: perVariant((variant) => probeSubject(file[variant], kind)),
    file,
    async run(variant) {
      // Lookup only reads the registration, so one session serves every sample; each wake
      // consumes its mail, so every sample gets a session of its own.
      const sessionId = plugin === "paseo" ? "active-paseo" : unique("active-paseo-mail");
      if (plugin === "paseo") shared ??= registerSession(context, "claude", sessionId);
      const identity =
        plugin === "paseo" ? await shared : await registerSession(context, "claude", sessionId);
      const subject = unique("plugin-startup notice");
      const config = {
        cwd: context.lake.cwd,
        provider: "claude",
        sessionId,
        identity: required(identity, "session identity"),
        subject,
        sendCommand: context.lake.sendCommand(required(identity, "session identity"), subject),
      };
      const result = await spawn([bun, probe, file[variant], kind, JSON.stringify(config)], {
        cwd: "/",
        env: context.lake.env,
        watchdogMs,
      });
      silent(result.stderr, `${kind} probe`);
      const figures = activeFigures.parse(parseJson(result.stdout, `${kind} probe`));
      return { ms: { [name]: figures.activeMs }, outputs: { [name]: figures.output } };
    },
  };
}

export async function groupsOf(context: Context, plugin: PluginName): Promise<Group[]> {
  if (plugin === "paseo" || plugin === "paseo-mail")
    return [noPeerHost(context, plugin, "paseo"), activePaseo(context, plugin)];
  return [
    await noPeerHook(context, plugin, "claude"),
    await noPeerHook(context, plugin, "codex"),
    noPeerHost(context, plugin, "pi"),
    await activeHook(context, plugin, "claude"),
    await activeHook(context, plugin, "codex"),
    activePi(context, plugin),
  ];
}

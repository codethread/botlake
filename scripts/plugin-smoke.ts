// Smoke the harness plugins: install the built marketplace into throwaway Claude Code, Codex and
// Pi configs, prove each harness lists exactly the source manifest's plugins and runs every
// plugin's start hook or extension without error, then delete the configs. The proof is what the
// harness itself reports: Claude's hook events, Codex's hook notifications and Pi's extension
// errors. It spends no tokens: the configs have no login, so a session stops at authentication
// after its start hooks ran (Pi gets an invalid key for the same reason).
// A harness missing from PATH fails, because a release must cover all three. A harness that
// outlives our timeout fails, whatever it logged first. SIGINT and SIGTERM stop the harness and
// remove every scratch directory before exiting.
// Usage: bun scripts/plugin-smoke.ts [DIR] [--only claude,codex,pi]
//   DIR defaults to a fresh `scripts/plugins.ts` build in a temporary directory.
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { marketplacePath, marketplaceSchema } from "./release/plugins.ts";

const harnesses = ["claude", "codex", "pi"] as const;
type Harness = (typeof harnesses)[number];
type Env = Record<string, string>;
type Ran = { code: number; out: string };

const root = resolve(import.meta.dir, "..");
const marketplace = "botlake";
const identityMarker = "Botlake identity";
const harnessTimeoutMs = 60_000;

// Nothing from the caller's environment may reach a harness: a provider key would bill and
// BL_* would select a real lake. Hooks still need bun, botlake and bl from PATH.
const baseEnv: Env = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM", "SHELL", "USER", "LOGNAME"].flatMap(
    (key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    },
  ),
);

class CheckFailed extends Error {}
function fail(message: string): never {
  throw new CheckFailed(message);
}
const tail = (text: string) =>
  text
    .trim()
    .split("\n")
    .slice(-6)
    .map((line) => line.slice(0, 200))
    .join("\n");

// Everything a signal must clean up: running harnesses and scratch directories.
const children = new Set<Bun.Subprocess>();
const scratch = new Set<string>();
let stopping = false;

/** Register a running harness so a signal can take it down. */
function track<P extends Bun.Subprocess>(proc: P): P {
  children.add(proc);
  void proc.exited.then(() => children.delete(proc));
  return proc;
}

/**
 * Kill a harness and everything it started. Harnesses give their hooks and extension hosts
 * processes groups of their own, so the harness's group is not enough: walk the process tree first.
 */
function killTree(proc: Bun.Subprocess) {
  const table = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString();
  const childrenOf = new Map<number, number[]>();
  for (const line of table.trim().split("\n")) {
    const [pid = 0, ppid = 0] = line.trim().split(/\s+/u).map(Number);
    childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid]);
  }
  const doomed = [proc.pid];
  for (const pid of doomed) doomed.push(...(childrenOf.get(pid) ?? []));
  for (const pid of doomed.toReversed())
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
}

async function scratchDir(prefix: string) {
  if (stopping) fail("interrupted");
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.add(dir);
  return dir;
}

async function dispose(dir: string) {
  await rm(dir, { recursive: true, force: true });
  scratch.delete(dir);
}

/** After a signal the handler owns the exit: a harness it killed must not let the run carry on. */
async function parkWhenStopping() {
  if (stopping) await new Promise(() => {});
}

function onSignal(signal: "SIGINT" | "SIGTERM", code: number) {
  process.on(signal, () => {
    stopping = true;
    for (const proc of children) killTree(proc);
    void Promise.all([...children].map((proc) => proc.exited))
      .then(() => Promise.all([...scratch].map((dir) => dispose(dir))))
      .finally(() => {
        console.error(`\nplugin-smoke interrupted by ${signal}`);
        process.exit(code);
      });
  });
}
onSignal("SIGINT", 130);
onSignal("SIGTERM", 143);

/** Run a command to completion. A run that outlives its timeout is a failure, never a result. */
async function runCommand(
  cmd: string[],
  options: { env: Env; cwd: string; timeoutMs?: number | undefined },
): Promise<Ran> {
  if (stopping) fail("interrupted");
  const proc = track(
    Bun.spawn(cmd, {
      cwd: options.cwd,
      env: options.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const timeoutMs = options.timeoutMs ?? harnessTimeoutMs;
  const state = { timedOut: false };
  const timer = setTimeout(() => {
    state.timedOut = true;
    killTree(proc);
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  await parkWhenStopping();
  if (state.timedOut)
    fail(`\`${cmd.join(" ")}\` was killed after ${timeoutMs / 1000}s:\n${tail(stdout + stderr)}`);
  return { code, out: stdout + stderr };
}

/** One harness: its throwaway config and the helpers its ordered checks share. */
type Session = {
  env: Env;
  cwd: string;
  config: string;
  /** The plugin names the source manifest says a release ships. */
  plugins: string[];
  dir: string;
  exec: (cmd: string[], timeoutMs?: number) => Promise<Ran>;
  /** Run a command that must exit zero. */
  must: (cmd: string[], timeoutMs?: number) => Promise<string>;
};

/** Fail unless a built marketplace lists exactly the source plugins. */
function sameSet(what: string, built: string[], plugins: string[]) {
  const missing = plugins.filter((name) => !built.includes(name));
  const extra = built.filter((name) => !plugins.includes(name));
  if (missing.length > 0 || extra.length > 0 || built.length !== plugins.length)
    fail(
      [
        `${what} lists [${built.join(", ")}], the source manifest ships [${plugins.join(", ")}]`,
        ...(missing.length > 0 ? [`missing ${missing.join(", ")}`] : []),
        ...(extra.length > 0 ? [`unexpected ${extra.join(", ")}`] : []),
      ].join("; "),
    );
}

async function builtJson<T extends z.ZodType>(s: Session, file: string, schema: T) {
  const text = await readFile(join(s.dir, file), "utf8").catch(() => fail(`${file} is missing`));
  return schema.parse(JSON.parse(text));
}

const named = z.object({ plugins: z.array(z.object({ name: z.string() })) });

const jsonRpc = z.object({ id: z.number().optional(), method: z.string().optional() }).loose();
const hooksList = z.object({
  result: z.object({
    data: z.array(
      z.object({
        hooks: z.array(
          z.object({
            key: z.string(),
            pluginId: z.string(),
            eventName: z.string(),
            currentHash: z.string(),
            trustStatus: z.string(),
          }),
        ),
      }),
    ),
  }),
});
const hookRun = z.object({
  method: z.literal("hook/completed"),
  params: z.object({
    run: z.object({
      eventName: z.string(),
      status: z.string(),
      sourcePath: z.string(),
      entries: z.array(z.object({ kind: z.string(), text: z.string() })),
    }),
  }),
});
const threadStarted = z.object({
  id: z.literal(2),
  result: z.object({ thread: z.object({ id: z.string() }) }),
});

type CodexMessage = unknown;

/**
 * Talk to `codex app-server` until `handle` returns an answer; undefined means it timed out.
 * `handle` sees every message and may send follow-up requests.
 */
async function codexServer<T>(
  s: Session,
  first: object[],
  handle: (message: CodexMessage, send: (request: object) => void) => T | undefined,
): Promise<T | undefined> {
  if (stopping) fail("interrupted");
  const proc = track(
    Bun.spawn(["codex", "app-server"], {
      cwd: s.cwd,
      env: s.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
  const send = (request: object) => {
    void proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
  };
  const timer = setTimeout(() => {
    killTree(proc);
  }, harnessTimeoutMs);
  send({
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "plugin-smoke", version: "0" } },
  });
  send({ method: "initialized" });
  for (const request of first) send(request);
  let buffered = "";
  try {
    for await (const chunk of proc.stdout) {
      buffered += new TextDecoder().decode(chunk);
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const answer = handle(JSON.parse(line), send);
        if (answer !== undefined) return answer;
      }
    }
    return undefined;
  } finally {
    clearTimeout(timer);
    killTree(proc);
    await proc.exited;
    await parkWhenStopping();
  }
}

async function codexHooks(s: Session) {
  const reply = await codexServer(s, [{ id: 2, method: "hooks/list", params: {} }], (message) => {
    return jsonRpc.parse(message).id === 2
      ? hooksList.parse(message).result.data.flatMap((entry) => entry.hooks)
      : undefined;
  });
  return reply ?? fail("codex app-server answered no hooks/list request");
}

/** Start a turn, which fires SessionStart hooks, and collect each plugin's completed run. */
async function codexStartHooks(s: Session) {
  const runs = new Map<string, z.infer<typeof hookRun>["params"]["run"]>();
  const pluginOf = (path: string) => s.plugins.find((name) => path.includes(`/${name}/`));
  await codexServer(
    s,
    [{ id: 2, method: "thread/start", params: { cwd: s.cwd } }],
    (message, send) => {
      const started = threadStarted.safeParse(message);
      // The 401 that follows comes from the missing login; the hooks have already reported.
      if (started.success)
        send({
          id: 3,
          method: "turn/start",
          params: {
            threadId: started.data.result.thread.id,
            input: [{ type: "text", text: "ok" }],
          },
        });
      const completed = hookRun.safeParse(message);
      if (completed.success && completed.data.params.run.eventName === "sessionStart") {
        const name = pluginOf(completed.data.params.run.sourcePath);
        if (name !== undefined) runs.set(name, completed.data.params.run);
      }
      return runs.size === s.plugins.length ? true : undefined;
    },
  );
  return { runs, pluginOf };
}

const claudeHookResponse = z.object({
  type: z.literal("system"),
  subtype: z.literal("hook_response"),
  hook_event: z.string(),
  exit_code: z.number(),
  outcome: z.string(),
  stderr: z.string(),
});

const checks: Record<Harness, (s: Session) => [name: string, check: () => Promise<void>][]> = {
  claude: (s) => {
    const debugLog = join(s.config, "debug.log");
    return [
      [
        "built marketplace lists exactly the source plugins",
        async () => {
          const listed = await builtJson(s, ".claude-plugin/marketplace.json", named);
          sameSet(
            ".claude-plugin/marketplace.json",
            listed.plugins.map((plugin) => plugin.name),
            s.plugins,
          );
        },
      ],
      [
        "marketplace add and plugin install",
        async () => {
          await s.must(["claude", "plugin", "marketplace", "add", s.dir]);
          for (const name of s.plugins)
            await s.must(["claude", "plugin", "install", `${name}@${marketplace}`]);
        },
      ],
      [
        "each plugin is listed and enabled",
        async () => {
          const listed = await s.must(["claude", "plugin", "list"]);
          const blocks = listed.split(/\n(?=\s*❯ )/u);
          const installed = blocks.flatMap((block) => block.match(/(\S+)@botlake/u)?.[1] ?? []);
          sameSet("claude plugin list", installed, s.plugins);
          for (const block of blocks.filter((part) => part.includes(`@${marketplace}`))) {
            if (!block.includes("enabled")) fail(`not enabled:\n${block}`);
            // The marketplace is read in place, so a rebuild needs no reinstall.
            if (!/Read from: .*\/botlake-[a-z-]+$/mu.test(block))
              fail(`not read from the built directory:\n${block}`);
          }
        },
      ],
      [
        "each plugin declares hooks",
        async () => {
          for (const name of s.plugins) {
            const details = await s.must(["claude", "plugin", "details", `${name}@${marketplace}`]);
            if (!/Hooks \([1-9]\d*\)/u.test(details))
              fail(`${name} declares no hooks:\n${tail(details)}`);
          }
        },
      ],
      [
        "every SessionStart hook runs and reports no error",
        async () => {
          // Exits "Not logged in" after the start hooks ran; --bare would skip them.
          const ran = await s.exec([
            "claude",
            "-p",
            "ok",
            "--debug-file",
            debugLog,
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-hook-events",
          ]);
          // The adapters report their own failures on stderr and exit 0, so status alone is not enough.
          const responses = ran.out.split("\n").flatMap((line) => {
            const parsed = claudeHookResponse.safeParse(
              line.startsWith("{") ? JSON.parse(line) : null,
            );
            return parsed.success && parsed.data.hook_event === "SessionStart" ? [parsed.data] : [];
          });
          if (responses.length < s.plugins.length)
            fail(
              `${responses.length} SessionStart hook responses, expected one per plugin (${s.plugins.length})`,
            );
          for (const response of responses) {
            if (response.exit_code !== 0 || response.outcome !== "success")
              fail(`a SessionStart hook exited ${response.exit_code} (${response.outcome})`);
            if (response.stderr !== "")
              fail(
                `a SessionStart hook reported an error: ${response.stderr.trim().split("\n")[0] ?? ""}`,
              );
          }
          const log = await readFile(debugLog, "utf8").catch(() =>
            fail("claude wrote no debug log"),
          );
          for (const name of s.plugins) {
            const finished = log
              .split("\n")
              .find(
                (line) =>
                  line.includes("SessionStart:startup") &&
                  line.includes(`(plugin ${name}@${marketplace}) finished`),
              );
            if (finished === undefined) fail(`no SessionStart hook finished for ${name}`);
            if (!finished.includes("finished with status 0"))
              fail(`SessionStart hook for ${name} failed: ${finished}`);
            // claude.ts is the early-access hooks module; it only loads when the build ships one.
            if (
              (await Bun.file(join(s.dir, name, "claude.ts")).exists()) &&
              !log.includes(`hooks module ${name}@${marketplace} loaded`)
            )
              fail(`hooks module for ${name} did not load`);
          }
        },
      ],
    ];
  },
  codex: (s) => [
    [
      "built marketplace lists exactly the source plugins",
      async () => {
        const listed = await builtJson(s, ".agents/plugins/marketplace.json", named);
        sameSet(
          ".agents/plugins/marketplace.json",
          listed.plugins.map((plugin) => plugin.name),
          s.plugins,
        );
      },
    ],
    [
      "marketplace add and plugin add",
      async () => {
        await s.must(["codex", "plugin", "marketplace", "add", s.dir]);
        for (const name of s.plugins)
          await s.must(["codex", "plugin", "add", `${name}@${marketplace}`]);
      },
    ],
    [
      "hooks are discovered for exactly the source plugins",
      async () => {
        const hooks = await codexHooks(s);
        const found = [
          ...new Set(hooks.map((hook) => hook.pluginId.replace(`@${marketplace}`, ""))),
        ];
        sameSet("codex hooks/list", found, s.plugins);
      },
    ],
    [
      "hooks can be trusted",
      async () => {
        // Codex runs only trusted hooks, and trusting is interactive (/hooks). This writes the state
        // /hooks would: an undocumented config format, checked on Codex 0.175.0.
        const hooks = await codexHooks(s);
        const state = hooks.map((hook) => {
          const [hash = "", content = ""] = hook.currentHash.split("/");
          return `[hooks.state."${hook.key}"]\ntrusted_hash = "${hash}"\ntrusted_content_hash = "${content}"\n`;
        });
        const config = join(s.config, "config.toml");
        await Bun.write(config, `${await readFile(config, "utf8")}\n${state.join("\n")}`);
        const untrusted = (await codexHooks(s)).filter((hook) => hook.trustStatus !== "trusted");
        if (untrusted.length > 0)
          fail(
            `still untrusted: ${untrusted.map((hook) => `${hook.pluginId} ${hook.eventName}`).join(", ")}`,
          );
      },
    ],
    [
      "every SessionStart hook runs and reports no error",
      async () => {
        const { runs } = await codexStartHooks(s);
        const missing = s.plugins.filter((name) => !runs.has(name));
        if (missing.length > 0) fail(`no completed SessionStart hook for ${missing.join(", ")}`);
        for (const [name, hook] of runs) {
          const problem = hook.entries.find((entry) => entry.kind !== "context");
          if (hook.status !== "completed" || problem !== undefined)
            fail(
              `SessionStart hook for ${name} ${hook.status}${problem === undefined ? "" : `: ${problem.kind}: ${problem.text.split("\n")[0] ?? ""}`}`,
            );
        }
        const injected = [...runs.values()].some((hook) =>
          hook.entries.some((entry) => entry.text.includes(identityMarker)),
        );
        if (!injected) fail(`no SessionStart hook injected "${identityMarker}"`);
      },
    ],
  ],
  pi: (s) => [
    [
      "built package lists exactly the source plugins",
      async () => {
        const pkg = await builtJson(
          s,
          "package.json",
          z.object({ pi: z.object({ extensions: z.array(z.string()) }) }),
        );
        sameSet(
          "package.json pi.extensions",
          pkg.pi.extensions.map((entry) => entry.replace(/^\.\/(.*)\/pi\.ts$/u, "$1")),
          s.plugins,
        );
      },
    ],
    [
      "install the root package",
      async () => {
        await s.must(["pi", "install", s.dir]);
      },
    ],
    [
      "each extension loads",
      async () => {
        const doctor = await s.must(["pi", "doctor"]);
        const loaded = doctor
          .split("\n")
          .filter((entry) => entry.includes("run time") && entry.includes("/pi.ts)"));
        for (const name of s.plugins) {
          const line = loaded.find((entry) => entry.includes(`(${name}/pi.ts)`));
          if (line === undefined) fail(`pi doctor does not list ${name}/pi.ts`);
          if (!line.includes("loaded")) fail(`${name}/pi.ts did not load: ${line}`);
        }
      },
    ],
    [
      "a session runs every extension handler without error",
      async () => {
        // An invalid key fails with 401 before any token is spent. The model name is never billed.
        // Pi reports a throwing handler as "Extension error (<file>): <message>" and ends a healthy
        // run with agent_settled, so a hang or an error in any plugin is visible.
        const ran = await s.exec([
          "pi",
          "-p",
          "--mode",
          "json",
          "--offline",
          "--model",
          "anthropic/claude-haiku-5-5",
          "--api-key",
          "invalid",
          "ok",
        ]);
        const errors = ran.out.split("\n").filter((line) => line.startsWith("Extension error"));
        if (errors.length > 0) fail(errors.join("\n"));
        if (!ran.out.split("\n").some((line) => line.startsWith('{"type":"agent_settled"')))
          fail(`the session never settled:\n${tail(ran.out)}`);
        if (!(await sessionLogs(join(s.config, "sessions"), identityMarker)))
          fail(`no Pi session log carries "${identityMarker}"`);
      },
    ],
  ],
};

async function sessionLogs(dir: string, needle: string): Promise<boolean> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    if ((await Bun.file(join(entry.parentPath, entry.name)).text()).includes(needle)) return true;
  }
  return false;
}

const configVariable: Record<Harness, string> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  pi: "PI_CODING_AGENT_DIR",
};

async function smoke(harness: Harness, dir: string, plugins: string[]): Promise<string | null> {
  if (Bun.which(harness) === null) return `${harness} is not on PATH`;
  const base = await scratchDir(`plugin-smoke-${harness}-`);
  try {
    const config = join(base, "config");
    // The working directory sits outside any lake, so hooks run but stay silent.
    const cwd = join(base, "cwd");
    await mkdir(config);
    await mkdir(cwd);
    const env = { ...baseEnv, [configVariable[harness]]: config };
    const exec: Session["exec"] = (cmd, timeoutMs) => runCommand(cmd, { env, cwd, timeoutMs });
    const session: Session = {
      env,
      cwd,
      config,
      plugins,
      dir,
      exec,
      must: async (cmd, timeoutMs) => {
        const ran = await exec(cmd, timeoutMs);
        if (ran.code !== 0) fail(`\`${cmd.join(" ")}\` exited ${ran.code}:\n${tail(ran.out)}`);
        return ran.out;
      },
    };
    for (const [name, check] of checks[harness](session)) {
      try {
        await check();
        console.log(`ok   ${harness}: ${name}`);
      } catch (error) {
        const detail = error instanceof CheckFailed ? error.message : String(error);
        console.log(`FAIL ${harness}: ${name}\n${detail}`);
        return `${name}: ${detail.split("\n")[0]}`;
      }
    }
    return null;
  } finally {
    await dispose(base);
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { only: { type: "string" } },
});
const requested = (values.only ?? harnesses.join(",")).split(",").map((name) => name.trim());
const selected = harnesses.filter((harness) => requested.includes(harness));
if (selected.length !== requested.length) {
  console.error(`--only takes a comma-separated subset of ${harnesses.join(", ")}`);
  process.exit(2);
}

// The plugins a release ships are the source manifest's, not whatever the build happens to hold.
const plugins = marketplaceSchema
  .parse(JSON.parse(await readFile(join(root, marketplacePath), "utf8")))
  .plugins.map((plugin) => plugin.name);
const built = positionals[0] === undefined ? await scratchDir("plugin-smoke-build-") : null;
const failures: string[] = [];
try {
  if (built !== null) {
    const build = await runCommand(["bun", "scripts/plugins.ts", built], {
      env: baseEnv,
      cwd: root,
    });
    if (build.code !== 0) throw new Error(`plugin build failed:\n${tail(build.out)}`);
  }
  const dir = resolve(built ?? positionals[0] ?? "");
  console.log(`plugin-smoke: ${dir} (${plugins.join(", ")})`);
  for (const harness of selected) {
    const failure = await smoke(harness, dir, plugins);
    if (failure !== null) failures.push(`${harness}: ${failure}`);
  }
} finally {
  if (built !== null) await dispose(built);
}

if (failures.length > 0) {
  console.error(`\nplugin-smoke failed:\n${failures.map((failure) => `  ${failure}`).join("\n")}`);
  process.exit(1);
}
console.log(`\nplugin-smoke passed: ${selected.join(", ")}`);

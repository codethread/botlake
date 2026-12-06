import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { commands } from "./cli-process.ts";
import type { Host, Trace } from "./trace.ts";

type Run = ReturnType<typeof commands>;
type RecordCommand = (name: string, ...args: Parameters<Run>) => Promise<void>;

/** The 648 execution tranche; no help case (including bin and eval help) may be deferred. */
export const deferredCliCases: ReadonlySet<string> = new Set([
  "usage-bin-action",
  "usage-bin-list-extra",
  "usage-bin-build-missing-name",
  "usage-bin-run-missing-name",
  "usage-eval-missing-source",
  "usage-eval-invalid-timeout",
  "bin-list",
  "bin-list-inactive",
  "bin-build-no-recipe",
  "bin-build-failure",
  "bin-run-unbuilt",
  "bin-run-unknown",
  "bin-run-not-executable",
  "bin-run-missing-command",
  "bin-build-success",
  "bin-run-propagates-exit",
  "bin-run-terminal",
  "bin-run-propagates-signal",
  "eval-success",
  "eval-file-with-cwd",
  "eval-stdin",
  "eval-terminal",
  "eval-deadline",
  "eval-interrupt",
]);

export async function capture(host: Host, trace: Trace, skip?: ReadonlySet<string>): Promise<void> {
  const run = commands(host);
  const record: RecordCommand = async (name, ...args) => {
    if (skip?.has(name) === true) return;
    const result = await run(...args);
    if (["status", "lake-status", "lake-status-after-host-restart", "admin-version"].includes(name))
      result.stdout = trace.control(result.stdout);
    else if (
      [
        "lake-start",
        "lake-restart",
        "lake-restart-after-env-remove",
        "lake-info",
        "lake-list-pipe",
        "lake-list-terminal",
        "lake-stop",
        "bin-run-propagates-exit",
        "bin-run-terminal",
        "eval-file-with-cwd",
      ].includes(name)
    )
      result.stdout = trace.paths(result.stdout);
    else if (name === "bin-run-not-executable") result.stderr = trace.paths(result.stderr);
    trace.add(name, result);
  };

  await captureHelpAndUsage(host, record);
  await captureInit(host, trace, run);

  const workspace = await host.workspace("cli-lake", ["./commands.ts"]);
  await prepareLake(workspace);
  await record("env-add", ["env", "add", "PARITY_CLI_VALUE=hello=world"]);
  await record("lake-start", ["lake", "start", "--workspace", workspace], {
    env: { PARITY_CLI_VALUE: "caller-start" },
  });
  const select = ["--workspace", "cli-lake"];
  await record("env-inherited-versus-lake-and-caller", [...select, "environments"], {
    program: "bl",
    env: { PARITY_CLI_VALUE: "caller-invoke" },
  });
  await record("env-add-empty", ["env", "add", "PARITY_CLI_VALUE="]);
  await record("lake-restart", ["lake", "restart", ...select]);
  await record("env-inherited-empty", [...select, "environments"], { program: "bl" });
  await record("env-remove", ["env", "remove", "PARITY_CLI_VALUE"]);
  await record("env-remove-invalid-name", ["env", "remove", "BAD=NAME"]);
  await record("lake-restart-after-env-remove", ["lake", "restart", ...select]);
  await record("env-inherited-after-remove", [...select, "environments"], { program: "bl" });

  await record("status", ["status"]);
  await record("host-status", ["host-status"]);
  await record("lake-status", ["lake", "status", ...select]);
  await record("lake-info", ["lake", "info", ...select]);
  await record("lake-list-pipe", ["lake", "list"]);
  await record("lake-list-terminal", ["lake", "list"], { terminal: "stdout" });

  const adminError = ["not-a-command"];
  await record("admin-error-pipe", adminError);
  await record("admin-error-terminal", adminError, { terminal: "stderr" });
  await record("admin-error-terminal-no-color", adminError, {
    terminal: "stderr",
    env: { NO_COLOR: "" },
  });
  for (const mode of ["plain", "pretty", "json"]) {
    await record(`admin-error-terminal-${mode}`, adminError, {
      terminal: "stderr",
      env: { BL_ERROR_FORMAT: mode },
    });
    await record(`bl-error-pipe-${mode}`, [...select, "reject"], {
      program: "bl",
      env: { BL_ERROR_FORMAT: mode },
    });
  }
  await record("bl-error-terminal", [...select, "reject"], { program: "bl", terminal: "stderr" });
  await record("bl-error-force-json", [...select, "--json", "reject"], {
    program: "bl",
    terminal: "stderr",
    env: { BL_ERROR_FORMAT: "pretty" },
  });

  await record("bl-command", [...select, "echo", "greetings π"], { program: "bl" });
  await record("bl-command-terminal", [...select, "echo", "greetings π"], {
    program: "bl",
    terminal: "stdout",
  });
  const blHelp = [...select, "help", "echo"];
  await record("bl-help-operations", [...select, "help"], { program: "bl" });
  await record("bl-help-operation-pipe", blHelp, { program: "bl" });
  await record("bl-help-operation-terminal", blHelp, {
    program: "bl",
    terminal: "stdout",
    env: { NO_COLOR: "1" },
  });
  await record("bl-help-operation-terminal-force-json", [...select, "--json", "help", "echo"], {
    program: "bl",
    terminal: "stdout",
  });
  for (const topic of ["about", "prime", "schema"]) {
    await record(`bl-${topic}-operation`, [...select, topic, "echo"], { program: "bl" });
  }

  await captureBins(workspace, select, record);
  await captureEval(workspace, select, record);
  await record("restart-host", ["restart-host"]);
  await record("lake-status-after-host-restart", ["lake", "status", ...select]);
  await record("lake-stop", ["lake", "stop", ...select]);
  await record("lake-status-after-stop", ["lake", "status", ...select]);
}

async function captureHelpAndUsage(host: Host, record: RecordCommand) {
  // These paths must work without a daemon, even when forwarded to the selected admin implementation.
  const offline = { env: { BL_HOME: join(host.dir, "offline") } };
  for (const topic of [
    "init",
    "start",
    "status",
    "stop",
    "env",
    "env add",
    "env remove",
    "restart-host",
    "host-status",
    "lake",
    "lake start",
    "lake restart",
    "lake stop",
    "lake status",
    "lake info",
    "lake list",
    "lake eval",
    "bin",
    "bin list",
    "bin build",
    "bin run",
    "completions",
    "completions zsh",
    "--version",
  ]) {
    const words = topic.split(" ");
    const label = topic === "--version" ? "version" : words.join("-");
    await record(`admin-help-topic-${label}`, ["help", ...words], offline);
    if (topic !== "--version")
      await record(`admin-help-flag-${label}`, [...words, "--help"], offline);
  }
  await record("help-inspect", ["help", "inspect"], offline);
  // Neither client can select a socket without a home. Suppress Go stack addresses in its panic.
  await record("missing-home", ["status"], { env: { HOME: "", BL_HOME: "", GOTRACEBACK: "none" } });
  await record("admin-help-default", [], offline);
  await record("admin-help-flag", ["-h"], offline);
  await record("admin-help-topic", ["help"], offline);
  for (const group of ["bin", "lake", "env"]) {
    await record(`admin-help-default-${group}`, [group], offline);
  }
  await record("admin-help-lake-group-topic", ["lake", "help", "eval"], offline);
  await record("admin-help-bin-group-topic", ["bin", "help", "run"], offline);
  await record("admin-help-env-group-topic", ["env", "help", "add"], offline);
  await record("admin-version", ["--version"], offline);
  await record("completions-zsh", ["completions", "zsh"], offline);
  await record("bl-help-dispatcher", ["--help"], { ...offline, program: "bl" });

  const usage = {
    "unknown-help": ["help", "lake", "bogus"],
    "version-extra": ["--version", "extra"],
    "start-extra": ["start", "extra"],
    "status-extra": ["status", "extra"],
    "stop-extra": ["stop", "extra"],
    "restart-host-extra": ["restart-host", "extra"],
    "host-status-extra": ["host-status", "extra"],
    "init-extra": ["init", "extra"],
    "completions-shell": ["completions", "bash"],
    "env-action": ["env", "bogus"],
    "env-add-value": ["env", "add", "NAME"],
    "lake-action": ["lake", "bogus"],
    "lake-list-extra": ["lake", "list", "extra"],
    "lake-unknown-flag": ["lake", "status", "--bogus"],
    "lake-workspace-missing-value": ["lake", "status", "--workspace"],
    "lake-positional-workspace": ["lake", "status", "cli-lake"],
    "lake-no-workspace": ["lake", "status"],
    "bin-action": ["bin", "bogus"],
    "bin-list-extra": ["bin", "list", "extra"],
    "bin-build-missing-name": ["bin", "build"],
    "bin-run-missing-name": ["bin", "run"],
    "eval-missing-source": ["lake", "eval"],
    "eval-invalid-timeout": ["lake", "eval", "--timeout", "0ms", "return 1;"],
  };
  for (const [name, args] of Object.entries(usage)) await record(`usage-${name}`, args, offline);
  await record("usage-bl-missing-identity", ["--identity"], { ...offline, program: "bl" });
}

async function captureInit(host: Host, trace: Trace, run: Run) {
  // Observe the install invocation without ambient networking, caches or installer output.
  const fakeBin = join(host.dir, "init-bin");
  await mkdir(fakeBin);
  await writeFile(
    join(fakeBin, "bun"),
    `#!/bin/sh
printf "install cwd=%s argv:" "$PWD"
printf " <%s>" "$@"
printf "\\n"
printf "install diagnostic\\n" >&2
exit "$PARITY_INSTALL_STATUS"
`,
    { mode: 0o755 },
  );

  async function init(name: string, args: string[], env: Record<string, string> = {}) {
    const workspace = join(host.dir, name);
    const result = await run(["init", ...args], {
      cwd: workspace,
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, PARITY_INSTALL_STATUS: "0", ...env },
    });
    result.stdout = trace.paths(result.stdout);
    result.stderr = trace.paths(result.stderr);
    const dir = join(workspace, ".botlake");
    const entries = await readdir(dir).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (entries === null) return { ...result, files: null };
    const files: Record<string, string> = {};
    for (const entry of entries.toSorted())
      files[entry] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await Bun.file(join(dir, entry)).arrayBuffer(),
      );
    return { ...result, files };
  }

  const fresh = join(host.dir, "fresh-project");
  await mkdir(fresh);
  await writeFile(join(fresh, "bun.lock"), "fixture: root lock present\n");
  trace.add(
    "init-reject-invalid-name",
    await init("fresh-project", ["--workspace", fresh, "--name", "123-invalid"]),
  );
  trace.add(
    "init-create-with-root-lock",
    await init("fresh-project", ["--workspace", fresh, "--name", "published"]),
  );
  trace.add("init-repeat", await init("fresh-project", [], { BL_WORKSPACE: fresh }));
  trace.add(
    "init-refuse-rename",
    await init("fresh-project", ["--workspace", fresh, "--name", "new-name"]),
  );

  const existing = join(host.dir, "existing-project");
  const config = join(existing, ".botlake");
  await mkdir(config, { recursive: true });
  await writeFile(join(existing, "bun.lock"), "fixture: root lock present\n");
  await writeFile(join(existing, "bunfig.toml"), "# root install policy\n");
  await writeFile(join(config, "bunfig.toml"), "# local install policy\n");
  await writeFile(join(config, ".gitignore"), "keep.me\n/node_modules/");
  await writeFile(
    join(config, "package.json"),
    '{"name":"preserve-me","dependencies":{"@botlake/core":"1.2.3","other":"3.4.5"},"scripts":{"example":"preserve me"}}\n',
  );
  trace.add(
    "init-preserve-existing-files-and-fields",
    await init("existing-project", ["--workspace", existing]),
  );

  const malformed = join(host.dir, "malformed-package");
  await mkdir(join(malformed, ".botlake"), { recursive: true });
  await writeFile(join(malformed, ".botlake/package.json"), '{"a":"\\u"}');
  trace.add(
    "init-malformed-package",
    await init("malformed-package", ["--workspace", malformed], {
      BL_ERROR_FORMAT: "json",
    }),
  );

  for (const [name, status] of [
    ["install-success", "0"],
    ["install-failure", "9"],
  ] as const) {
    const path = join(host.dir, name);
    await mkdir(join(path, ".botlake"), { recursive: true });
    if (status === "9") await writeFile(join(path, "bunfig.toml"), "# root install policy\n");
    trace.add(
      `init-${name}`,
      await init(name, ["--workspace", path], { PARITY_INSTALL_STATUS: status }),
    );
  }
}

async function prepareLake(workspace: string) {
  const path = (file: string) => JSON.stringify(join(workspace, file));
  await writeFile(
    join(workspace, "commands.ts"),
    `
import { defineOp, Fault } from "@botlake/core";
import { z } from "zod";

const echoInput = z.compile(z.object({ value: z.string() }));
const echoOutput = z.compile(z.string());
const empty = z.compile(z.object({}));
const json = z.compile(z.json());
export default { name: "cli-commands", activate(ctx) {
  ctx.register(defineOp({
    name: "echo", input: echoInput, output: echoOutput,
    jsonSchema: { input: echoInput, output: echoOutput },
    cli: { description: "Return the supplied text", positionals: [{ name: "value", type: "string", required: true }] },
    about: "Echoes the supplied text unchanged.", primer: "Pass the text as one argument.",
    handler: ({ value }) => value,
  }));
  ctx.register(defineOp({
    name: "reject", input: empty, output: json, cli: { description: "Return a fixture fault" },
    handler() { throw new Fault("parity/fixture", "Fixture rejected the call", { nested: { values: [3, null, false] } }); },
  }));
  ctx.register(defineOp({
    name: "environments", input: empty, output: json, cli: { description: "Inspect one environment key" },
    handler: (_, ctx) => ({
      inherited: process.env.PARITY_CLI_VALUE ?? null,
      lake: ctx.env.lake.PARITY_CLI_VALUE ?? null,
      caller: ctx.env.bl.PARITY_CLI_VALUE ?? null,
    }),
  }));
  ctx.bin("probe", { description: "Probe local execution", exec: { path: ${path("probe")}, env: { PROBE_VALUE: "recipe" } },
    build: { argv: ["/bin/sh", "-c", "cp probe-source probe && chmod +x probe"], cwd: ${JSON.stringify(workspace)} } });
  ctx.bin("cat", { description: "Copy stdin", exec: { command: "cat" } });
  ctx.bin("missing", { description: "Missing command", exec: { command: "botlake-parity-absent-command" } });
  ctx.bin("not-executable", { description: "Not executable", exec: { path: ${path("probe-source")} } });
  ctx.bin("failed-build", { description: "Fail the build recipe", exec: { path: ${path("not-built")} },
    build: { argv: ["/bin/sh", "-c", "echo build-log; echo build-diagnostic >&2; exit 9"], cwd: ${JSON.stringify(workspace)} } });
  ctx.bin("terminate", { description: "Terminate by signal", exec: { path: ${path("terminate")} } });
} };
`,
  );
  await writeFile(
    join(workspace, "probe-source"),
    `#!/usr/bin/env bun
const tty = process.stdin.isTTY === true;
console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), value: process.env.PROBE_VALUE, tty, columns: process.stdout.columns ?? null, stdin: tty ? null : await Bun.stdin.text() }));
console.error("child diagnostic");
process.exit(Number(process.env.PROBE_EXIT ?? 0));
`,
  );
  await writeFile(join(workspace, "terminate"), '#!/bin/sh\nkill -TERM "$$"\n', { mode: 0o755 });
}

async function captureBins(workspace: string, select: string[], record: RecordCommand) {
  await record("bin-list", ["bin", "list", ...select]);
  await record("bin-list-inactive", ["bin", "list", "--workspace", "missing-lake"]);
  await record("bin-build-no-recipe", ["bin", "build", ...select, "cat"]);
  await record("bin-build-failure", ["bin", "build", ...select, "failed-build"]);
  await record("bin-run-unbuilt", ["bin", "run", ...select, "probe"]);
  await record("bin-run-unknown", ["bin", "run", ...select, "unknown"]);
  await record("bin-run-not-executable", ["bin", "run", ...select, "not-executable"]);
  await record("bin-run-missing-command", ["bin", "run", ...select, "missing"]);
  await record("bin-build-success", ["bin", "build", ...select, "probe"]);
  await record("bin-run-propagates-exit", ["bin", "run", ...select, "probe", "--help", "--", ""], {
    cwd: workspace,
    input: "raw stdin\n",
    env: { PROBE_EXIT: "7", PROBE_VALUE: "caller" },
  });
  await record("bin-run-terminal", ["bin", "run", ...select, "probe"], { terminal: "stdout" });
  await record("bin-run-propagates-signal", ["bin", "run", ...select, "terminate"]);
}

async function captureEval(workspace: string, select: string[], record: RecordCommand) {
  const evalArgs = ["lake", "eval", ...select];
  await record("eval-success", [
    ...evalArgs,
    `
process.stdout.write("script stdout\\n");
console.error("script stderr");
return { answer: await api.call("echo", { value: "<eval>" }) };
`,
  ]);
  await writeFile(join(workspace, "report.js"), "return { cwd: process.cwd(), file: true };\n");
  await record("eval-file-with-cwd", [...evalArgs, "--cwd", workspace, "@report.js"]);
  await record("eval-stdin", [...evalArgs, "-"], { input: 'return "from stdin";\n' });
  await record("eval-terminal", [...evalArgs, 'console.log("diagnostic"); return "quoted";'], {
    terminal: "stdout",
  });
  await record(
    "eval-deadline",
    [
      ...evalArgs,
      "--timeout",
      "3s",
      'console.error("eval deadline armed"); await Bun.sleep(12_000); console.error("late eval completion"); return null;',
    ],
    { env: { BL_ERROR_FORMAT: "plain" } },
  );
  const marker = "eval interrupt armed\n";
  await record(
    "eval-interrupt",
    [
      ...evalArgs,
      "--timeout",
      "8s",
      `process.stderr.write(${JSON.stringify(marker)}); await Bun.sleep(12_000); console.error("late eval completion"); return null;`,
    ],
    { interruptAfter: marker, env: { BL_ERROR_FORMAT: "plain" } },
  );
}

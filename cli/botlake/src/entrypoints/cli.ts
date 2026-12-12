/**
 * The admin command tree. effect/cli owns parsing, help and shell completions; handlers import
 * their implementation lazily so a command loads only its own graph.
 */
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { bin as binHandler } from "./bin.ts";
import { relay, relayDisruption } from "./client.ts";
import { audienceConfig, callerEnv, errorFormatConfig, readConfig } from "./config.ts";
import { fileEffects } from "./file-services.ts";
import { audienceWarning } from "./output.ts";
import { versionLine } from "./version.ts";
import { selectWorkspace } from "./workspace.ts";

const home = "BL_HOME selects the supervisor home (default: ~/.botlake).";
const selection = `--workspace overrides BL_WORKSPACE; otherwise use the main Git checkout (shared
by linked worktrees). Outside Git, set BL_WORKSPACE or pass --workspace.`;

/** The default formatter indents only the first line of a description. */
const describe = (text: string) => Command.withDescription(text.replaceAll("\n", "\n  "));

/** Keep the original thrown value for the entrypoint's error renderer. */
export class HandlerFailure extends Error {
  readonly _tag = "HandlerFailure";

  constructor(cause: unknown) {
    super("admin command failed", { cause });
  }
}

/** Preserve the command's original failure for the renderer. */
const commandEffect = Effect.fn("cli.command")((run: () => Promise<void>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new HandlerFailure(cause) }),
);

/** A malformed BL_ERROR_FORMAT fails the command before it acts. */
const attempt = Effect.fn("cli.attempt")((run: () => Promise<void>) =>
  commandEffect(async () => {
    readConfig(errorFormatConfig);
    await run();
  }),
);

const allowDefaultHome = Flag.Boolean("allow-default-home").pipe(
  Flag.withDescription(
    "Operator override for a managed run targeting the account default home, or an older supervisor " +
      "that does not report its home. A reported home mismatch is never allowed.",
  ),
  Flag.withDefault(false),
);

const optional = (flag: Flag.Flag<string>) =>
  flag.pipe(
    Flag.optional,
    Flag.map((value) => Option.getOrUndefined(value)),
  );

const workspace = optional(
  Flag.String("workspace").pipe(
    Flag.withMetavar("PATH|NAME"),
    Flag.withDescription("Select a workspace (overrides BL_WORKSPACE)"),
  ),
);

function warnAudience(): void {
  if (readConfig(audienceConfig)) process.stderr.write(audienceWarning);
}

/** A supervisor request without arguments. */
const admin = (name: string, short: string, description: string) =>
  Command.make(name, {}, () => attempt(() => relay(name))).pipe(
    Command.withShortDescription(short),
    describe(description),
  );

const init = Command.make(
  "init",
  {
    workspace: optional(
      Flag.String("workspace").pipe(
        Flag.withMetavar("DIR"),
        Flag.withDescription("Workspace directory (overrides BL_WORKSPACE)"),
      ),
    ),
    name: optional(
      Flag.String("name").pipe(
        Flag.withMetavar("NAME"),
        Flag.withDescription("Published workspace name (default: directory basename)"),
      ),
    ),
  },
  (input) =>
    fileEffects.pipe(
      Effect.flatMap((run) =>
        attempt(async () => (await import("./init.ts")).initWorkspace(run, input)),
      ),
    ),
).pipe(
  Command.withShortDescription("Initialize workspace configuration"),
  describe(`Initialize inert .botlake/lake.ts configuration with Batteries selected and
pinned dependencies for Core and Batteries in .botlake/package.json. Add .botlake/.gitignore
entries for node_modules and the lake database. Create .botlake/bunfig.toml with isolated
installs and a seven-day minimum release age, excluding core and Batteries. Existing
bunfig.toml files are preserved. Run bun install --frozen-lockfile in .botlake unless a root
bun.lock exists; then print manual installation and workspace guidance instead. Report
guidance and install output on stderr. Existing package fields are preserved; if lake.ts
already exists, init reports it and makes no changes.

Without --workspace, use BL_WORKSPACE (a directory for init), then Git discovery of the main
checkout, including from linked worktrees and subdirectories. Outside Git, set BL_WORKSPACE or
pass --workspace. Names start with a letter and contain only letters, digits, underscores or
hyphens.`),
  Command.withExamples([
    { command: "botlake init" },
    { command: "botlake init --workspace /path/to/project --name work" },
  ]),
);

const start = Command.make("start", {}, () =>
  commandEffect(async () => {
    // Filesystem work abandoned by shutdown can still keep Bun alive after every owned resource
    // has closed. End the supervisor with its actual exit status, rather than waiting on that I/O.
    process.exit(await (await import("./start.ts")).start());
  }),
).pipe(
  Command.withShortDescription("Run the foreground supervisor"),
  describe(`Run the supervisor in the foreground. Keep this process running while using lakes; each
lake runs in its own runner process. ${home}`),
);

const status = admin(
  "status",
  "Show supervisor and active-lake status",
  `Show the running supervisor's real home path, botlakeVersion, supervisorBuildId, protocolVersion and registered
members ({path,name,coreVersion,lakeWireVersion}). Each member reports its own loaded Core version and
lake wire protocol version. protocolVersion describes CLI-supervisor
communication. activeProcesses maps canonical lake paths to nonterminal supervisor-owned
processes ({handle, owner, key}), including custody retained for stopped lakes. owner/key are
opaque consumer identifiers for further inspection. Lakes with no active custody records are
omitted; terminal evidence is excluded. This is an in-memory snapshot, not a restart lock: new
activity can start afterwards. ${home}`,
);

const hostDisruption = (name: "stop" | "restart-host", short: string, description: string) =>
  Command.make(name, { allowDefaultHome }, (input) =>
    attempt(() => relayDisruption(name, input.allowDefaultHome)),
  ).pipe(Command.withShortDescription(short), describe(description));

const stop = hostDisruption(
  "stop",
  "Stop the supervisor and its lakes",
  `Stop the supervisor and its managed lakes. ${home}`,
);

const restartHost = hostDisruption(
  "restart-host",
  "Restart all active lakes",
  `Stop every active lake, then restore each from its workspace configuration. The name is kept
from the retired Bun host. ${home}`,
);

const hostStatus = admin(
  "host-status",
  "Count active lakes and report a Core version",
  `Report {coreVersion,members}: the number of active lakes and the Core version of one of them
(empty when none). The name is kept from the retired Bun host. ${home}`,
);

const inspect = admin(
  "inspect",
  "Show a diagnostic snapshot of the supervisor",
  `Show a read-only diagnostic snapshot of the running supervisor, its members, in-flight
invocations, connections, buffers, trace export and process custody. ${home}`,
).pipe(Command.unlisted);

const envChanges = `Changes apply to future supervisor-launched processes that inherit its environment. Running
processes and caller-supplied environments are unchanged. Changes last until the supervisor
exits. ${home}`;

const env = Command.make("env").pipe(
  Command.withShortDescription("Add or remove supervisor environment variables"),
  describe(envChanges),
  Command.withSubcommands([
    Command.make(
      "add",
      {
        assignment: Argument.String("assignment").pipe(
          Argument.withMetavar("NAME=VALUE"),
          Argument.withDescription("NAME= sets an empty value"),
        ),
      },
      ({ assignment }) =>
        attempt(() => {
          const equals = assignment.indexOf("=");
          if (equals < 0) throw new Error("usage: botlake env add NAME=VALUE");
          return relay("env-add", "", {
            name: assignment.slice(0, equals),
            value: assignment.slice(equals + 1),
          });
        }),
    ).pipe(
      Command.withShortDescription("Add or replace a variable"),
      describe(`Add or replace a variable. ${envChanges}
Values passed as arguments may be visible in process listings or shell history.`),
    ),
    Command.make(
      "remove",
      { name: Argument.String("name").pipe(Argument.withMetavar("NAME")) },
      ({ name }) => attempt(() => relay("env-remove", "", { name })),
    ).pipe(
      Command.withShortDescription("Unset a variable"),
      describe(`Unset a variable. ${envChanges}`),
    ),
  ]),
);

/** A lake request for the selected workspace. */
const lakeRequest = (name: string, short: string, description: string) =>
  Command.make(name, { workspace }, (input) =>
    attempt(() => relay(`lake-${name}`, selectWorkspace(input.workspace))),
  ).pipe(Command.withShortDescription(short), describe(`${description}\n\n${selection}`));

const lake = Command.make("lake").pipe(
  Command.withShortDescription("Manage a workspace lake or evaluate code"),
  describe(`Manage a workspace lake or evaluate code.

${selection}
New lakes require a path; published names select active lakes.`),
  Command.withSubcommands([
    Command.make(
      "start",
      {
        workspace,
        install: Flag.Boolean("install").pipe(
          Flag.withDescription("Run bun install in .botlake before starting"),
          Flag.withDefault(false),
        ),
      },
      (input) =>
        attempt(() => {
          // Select first: a selection failure prints only its error, as in Go.
          const target = selectWorkspace(input.workspace);
          warnAudience();
          return relay(input.install ? "lake-install-start" : "lake-start", target, {
            env: callerEnv(),
          });
        }),
    ).pipe(
      Command.withShortDescription("Start a workspace lake"),
      describe(`Start the selected workspace lake. An already-running lake is returned as-is.

${selection}`),
    ),
    Command.make(
      "restart",
      {
        workspace,
        allowDefaultHome,
        replaceEnv: Flag.Boolean("replace-env").pipe(
          Flag.withDescription("Replace the lake's launch environment with the caller's"),
          Flag.withDefault(false),
        ),
      },
      (input) =>
        attempt(() => {
          const target = selectWorkspace(input.workspace);
          warnAudience();
          return relayDisruption(
            "lake-restart",
            input.allowDefaultHome,
            target,
            input.replaceEnv ? { env: callerEnv() } : {},
          );
        }),
    ).pipe(
      Command.withShortDescription("Reload its configuration and restart it"),
      describe(`Reload the selected workspace configuration and restart its lake with the same
launch environment. Pass --replace-env to use the caller's entire environment instead.
Use lake start if the lake is not running.

${selection}`),
    ),
    Command.make("stop", { workspace, allowDefaultHome }, (input) =>
      attempt(() =>
        relayDisruption("lake-stop", input.allowDefaultHome, selectWorkspace(input.workspace)),
      ),
    ).pipe(
      Command.withShortDescription("Stop a workspace lake"),
      describe(`Stop the selected lake without stopping the supervisor.

${selection}`),
    ),
    lakeRequest(
      "status",
      "Inspect a workspace lake",
      "Report whether the selected lake is ready, its coreVersion and lakeWireVersion.",
    ),
    lakeRequest(
      "info",
      "Show active-lake package and extension metadata",
      `Show the running lake's startup snapshot as JSON:
{path,name,packageJson,coreVersion,lakeWireVersion,extensions:[{name,description,specifier,module,source,packageJson,version,readme}]}.

Extensions follow selection order. Their name is the runtime extension name, not the package
name. description and version come from package.json, or null when absent; lakes on runtime
0.7.4 and earlier omit version. Paths are absolute; packageJson and readme are null when
absent. module is the selected entry; source is its defining module, preserved by configured
factories. Configuration edits appear after restart. This command neither loads modules nor
starts inactive lakes.`,
    ),
    Command.make("list", {}, () => attempt(() => relay("lake-list"))).pipe(
      Command.withShortDescription("List active lakes"),
      describe(`List currently active lakes as {path,name,coreVersion,lakeWireVersion}, sorted by
canonical path. This command does not start or discover inactive workspaces.`),
    ),
    Command.make(
      "eval",
      {
        workspace,
        cwd: optional(
          Flag.String("cwd").pipe(
            Flag.withMetavar("DIR"),
            Flag.withDescription("Set execution context independently of an explicit lake"),
          ),
        ),
        timeout: optional(
          Flag.String("timeout").pipe(
            Flag.withMetavar("DURATION"),
            Flag.withDescription("Deadline across execution and all calls (default: 30s)"),
          ),
        ),
        code: Argument.String("code").pipe(
          Argument.withMetavar("CODE|@FILE|-"),
          Argument.withDescription("Inline code, a caller-relative @file, or - for stdin"),
        ),
      },
      (input) =>
        fileEffects.pipe(
          Effect.flatMap((run) =>
            commandEffect(async () => (await import("./eval.ts")).evaluate(run, input)),
          ),
        ),
    ).pipe(
      Command.withShortDescription("Run trusted JavaScript against a running lake"),
      describe(`Run a trusted JavaScript async function body in a caller-side Bun process. Use
return to produce one JSON result.

Bindings:
  q                    Predicate builders from @botlake/core (and/or/not,
                       eq/ne/lt/lte/gt/gte/inArray, attr/param, exists/missing,
                       edgeOut/edgeIn).
  api.call(OP, INPUT)  Invoke a selected operation with JSON input; returns its JSON
                       result. Streaming operations are not supported.

The workspace must already be running. --workspace overrides BL_WORKSPACE; otherwise Git
discovery from --cwd or the caller's directory selects the main checkout's lake, shared by
linked worktrees. Outside Git, set BL_WORKSPACE or pass --workspace. Console and process
output go to stderr. Only the returned JSON goes to stdout. This is not a sandbox or a
read-only API: scripts have the caller's permissions, operations may mutate data, and
completed mutations are not rolled back on error. Calls do not share a snapshot. For node
selection pages and explicit attribute expansion, see "bl help node list"; a single page is
not a complete join input. Batteries must be selected for node, query and edge.`),
      Command.withExamples([
        { command: `botlake lake eval 'return await api.call("query", {});'` },
        {
          command: `botlake lake eval 'return await api.call("node", {command:"ready",where:q.eq(q.attr("project/kind"),"document"),limit:20});'`,
        },
        { command: "botlake lake eval --workspace work @report.js" },
        { command: "botlake lake eval --timeout 5s - < report.js" },
      ]),
    ),
  ]),
);

const binSelection = `${selection}
The selected lake must be active and provide its bins operation.`;
const binName = Argument.String("name").pipe(Argument.withMetavar("NAME"));
const runBin = (
  action: Parameters<typeof binHandler>[1],
  args: readonly string[],
  target: string | undefined,
) =>
  fileEffects.pipe(
    Effect.flatMap((run) =>
      commandEffect(async () => (await import("./bin.ts")).bin(run, action, args, target)),
    ),
  );

const bin = Command.make("bin").pipe(
  Command.withShortDescription("List, build or run extension-provided programs"),
  describe(`List, build or run extension-provided programs. Builds run only when requested.

${binSelection}`),
  Command.withSubcommands([
    Command.make("list", { workspace }, (input) => runBin("list", [], input.workspace)).pipe(
      Command.withShortDescription("List extension-declared programs"),
      describe(`List declared extension programs as JSON, with each program's name and description.
This does not start or build a program.

${binSelection}`),
    ),
    Command.make("build", { workspace, name: binName }, (input) =>
      runBin("build", [input.name], input.workspace),
    ).pipe(
      Command.withShortDescription("Run a program's declared build recipe"),
      describe(`Run NAME's declared build recipe in its configured working directory. A bin without a
build recipe cannot be built. Build is explicit; list and run do not invoke it automatically.

${binSelection}`),
    ),
    Command.make(
      "run",
      {
        workspace,
        name: binName,
        args: Argument.String("args").pipe(
          Argument.withMetavar("ARGS"),
          Argument.withDescription("Passed to the program; put flag-like arguments after --"),
          Argument.variadic(),
        ),
      },
      (input) => runBin("run", [input.name, ...input.args], input.workspace),
    ).pipe(
      Command.withShortDescription("Execute a program and pass arguments through"),
      describe(`Execute the declared program in the caller's working directory with inherited
stdin/stdout/stderr and its configured environment. Arguments after -- pass through
literally, including --help.

${binSelection}`),
      Command.withExamples([{ command: "botlake bin run NAME -- --help" }]),
    ),
  ]),
);

/** Replaces the built-in --version: release and build scripts read this JSON line. */
const version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(
    Flag.withAlias("v"),
    Flag.withDescription("Print this CLI's build and protocol versions as JSON (offline)"),
    Flag.withDefault(false),
  ),
  run: () => Effect.sync(() => process.stdout.write(versionLine())),
});

export const botlake = Command.make("botlake").pipe(
  Command.withGlobalFlags([version]),
  describe(`Botlake supervisor and admin CLI. Commands that select a workspace use --workspace,
then BL_WORKSPACE, then the main Git checkout. ${home}`),
  Command.withSubcommands([
    init,
    start,
    status,
    stop,
    env,
    restartHost,
    hostStatus,
    inspect,
    lake,
    bin,
  ]),
);

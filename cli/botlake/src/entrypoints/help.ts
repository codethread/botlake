const workspaceFlag = `Flags:
  --workspace PATH|NAME  Select a workspace (overrides BL_WORKSPACE)
`;
const workspaceSelection = `
Without either selection, use the main Git checkout (shared by linked worktrees).
Outside Git, set BL_WORKSPACE or pass --workspace. A new lake needs a path;
published names refer to active lakes.
`;
const binSelection = `${workspaceFlag}
Without either selection, use the main Git checkout. Outside Git, set
BL_WORKSPACE or pass --workspace. The selected lake must be active and provide
its bins operation.
`;

// Presentation is deliberately byte-for-byte compatible with the Go admin.
const topics: Readonly<Record<string, string>> = {
  "": `Usage:
  botlake <command> [flags]

Commands:
  init               Initialize workspace configuration
  start              Run the foreground supervisor
  status             Show supervisor and active-lake status
  stop               Stop the supervisor and its lakes
  env <command>      Add or remove supervisor environment variables
  restart-host       Restart the Bun host and restore active lakes
  host-status        Inspect the Bun host
  lake <command>     Manage a workspace lake or evaluate code
  bin <command>      List, build or run extension-provided programs
  completions zsh    Print the zsh completion script
  --version          Print this CLI's build and protocol versions

Use "botlake COMMAND --help", "botlake GROUP COMMAND --help", or
"botlake help COMMAND [SUBCOMMAND]" for details. Commands that select a
workspace use --workspace, then BL_WORKSPACE, then the main Git checkout.
BL_HOME selects the supervisor home (default: ~/.botlake).
`,
  init: `Usage:
  botlake init [--workspace DIR] [--name NAME]

Initialize inert .botlake/lake.ts configuration with Batteries selected and
pinned dependencies for Core and Batteries in .botlake/package.json. Add .botlake/.gitignore entries for
node_modules and the lake database. Create .botlake/bunfig.toml with isolated
installs and a seven-day minimum release age, excluding core and Batteries.
Existing bunfig.toml files are preserved. Run bun install --frozen-lockfile in
.botlake unless a root bun.lock exists; then print manual installation and
workspace guidance instead. Report guidance and install output on stderr.
Existing package fields are preserved; if lake.ts already exists, init reports it
and makes no changes.

Flags:
  --workspace DIR  Workspace directory (overrides BL_WORKSPACE)
  --name NAME      Published workspace name (default: directory basename)

Without --workspace, use BL_WORKSPACE (a directory for init), then Git discovery
of the main checkout, including from linked worktrees and subdirectories.
Outside Git, set BL_WORKSPACE or pass --workspace. Names start with a letter
and contain only letters, digits, underscores or hyphens.

Examples:
  botlake init
  botlake init --workspace /path/to/project --name work
`,
  start: `Usage:
  botlake start

Run the supervisor in the foreground and start its Bun host. Keep this process
running while using lakes. BL_HOME selects the supervisor home (default:
~/.botlake); BL_CORE can select the core package (default: this checkout).
`,
  status: `Usage:
  botlake status

Show the running botlakeVersion, supervisorBuildId, protocolVersion, Bun host
readiness and registered members ({path,name,coreVersion,lakeWireVersion}).
Each member reports its own loaded Core version and lake wire protocol version.
protocolVersion describes CLI-supervisor communication.
activeProcesses maps canonical lake paths to nonterminal
supervisor-owned processes ({handle, owner, key}), including custody retained for
stopped lakes. owner/key are opaque consumer identifiers for further inspection.
Lakes with no active custody records are omitted; terminal evidence is excluded.
This is an in-memory snapshot, not a restart lock: new activity can start afterwards.
The supervisor home is BL_HOME (default: ~/.botlake).
`,
  stop: `Usage:
  botlake stop

Stop the supervisor and its managed lakes. The supervisor home is BL_HOME (default: ~/.botlake).
`,
  "restart-host": `Usage:
  botlake restart-host

Restart the Bun host and restore currently active lakes from their workspace
configuration. The supervisor home is BL_HOME (default: ~/.botlake).
`,
  "host-status": `Usage:
  botlake host-status

Inspect Bun host readiness, loaded core version and runtime status. The supervisor home is BL_HOME (default: ~/.botlake).
`,
  lake: `Usage:
  botlake lake <command> [flags]

Commands:
  start       Start a workspace lake
  restart     Reload its configuration and restart it
  stop        Stop a workspace lake
  status      Inspect a workspace lake
  info        Show active-lake package and extension metadata
  list        List active lakes
  eval        Run trusted JavaScript against a running lake

Workspace selection: --workspace PATH|NAME overrides BL_WORKSPACE; otherwise use
the main Git checkout. Outside Git, set BL_WORKSPACE or pass --workspace.
New lakes require a path; published names select active lakes.
"botlake help lake COMMAND" shows details.
`,
  "lake start": `Usage:
  botlake lake start [--workspace PATH|NAME] [--install]

Start the selected workspace lake. An already-running lake is returned as-is.

${workspaceFlag}  --install              Run bun install in .botlake before starting
${workspaceSelection}`,
  "lake restart": `Usage:
  botlake lake restart [--workspace PATH|NAME]

Reload the selected workspace configuration and restart its lake.

${workspaceFlag}${workspaceSelection}`,
  "lake stop": `Usage:
  botlake lake stop [--workspace PATH|NAME]

Stop the selected lake without stopping the supervisor.

${workspaceFlag}${workspaceSelection}`,
  "lake status": `Usage:
  botlake lake status [--workspace PATH|NAME]

Report whether the selected lake is ready, its coreVersion and lakeWireVersion.

${workspaceFlag}${workspaceSelection}`,
  "lake info": `Usage:
  botlake lake info [--workspace PATH|NAME]

Show the running lake's startup snapshot as JSON:
{path,name,packageJson,coreVersion,lakeWireVersion,extensions:[{name,description,specifier,module,source,packageJson,version,readme}]}.

Extensions follow selection order. Their name is the runtime extension name,
not the package name. description and version come from package.json, or null
when absent; lakes on runtime 0.7.4 and earlier omit version.
Paths are absolute; packageJson and readme
are null when absent. module is the selected entry; source is its defining
module, preserved by configured factories. Configuration edits appear after
restart. This command neither loads modules nor starts inactive lakes.

${workspaceFlag}${workspaceSelection}`,
  "lake list": `Usage:
  botlake lake list

List currently active lakes as {path,name,coreVersion,lakeWireVersion}, sorted by canonical path.
This command does not start or discover inactive workspaces.
`,
  "lake eval": `Usage:
  botlake lake eval [--workspace PATH|NAME] [--cwd DIR] [--timeout DURATION] CODE|@FILE|-

Run a trusted JavaScript async function body in a caller-side Bun process.
Use return to produce one JSON result. Inline code, caller-relative @files and
stdin (-) are supported. Flags precede the source; -- ends flag parsing.

Bindings:
  q                 Predicate builders from @botlake/core (and/or/not,
                    eq/ne/lt/lte/gt/gte/inArray, attr/param, exists/missing,
                    edgeOut/edgeIn).
  api.call(OP, INPUT) Invoke a selected operation with JSON input; returns its
                    JSON result. Streaming operations are not supported.

The workspace must already be running. --workspace overrides BL_WORKSPACE;
otherwise Git discovery from --cwd or the caller's directory selects the main
checkout's lake, shared by linked worktrees. Outside Git, set BL_WORKSPACE or pass
--workspace. --cwd sets execution context independently of an explicitly selected
lake. The default deadline is 30s across execution and all calls.
Console and process output go to stderr. Only the returned JSON goes to stdout.
This is not a sandbox or a read-only API: scripts have the caller's permissions,
operations may mutate data, and completed mutations are not rolled back on error.
Calls do not share a snapshot. For node selection pages and explicit attribute
expansion, see "bl help node list"; a single page is not a complete join input.

Examples (Batteries must be selected for node/query/edge):
  botlake lake eval 'return await api.call("query", {});'
  botlake lake eval 'return await api.call("node", {command:"ready",where:q.eq(q.attr("project/kind"),"document"),limit:20});'
  botlake lake eval --workspace work @report.js
  botlake lake eval --timeout 5s - < report.js
`,
  env: `Usage:
  botlake env add NAME=VALUE
  botlake env remove NAME

Add or replace a variable (NAME= sets an empty value), or unset it.
Changes apply to future supervisor-launched processes that inherit its
environment. Running processes and caller-supplied environments are unchanged.
Changes last until the supervisor exits. BL_HOME selects the supervisor.
Values passed as arguments may be visible in process listings or shell history.
`,
  bin: `Usage:
  botlake bin <command> [flags]

Commands:
  list                  List extension-declared programs
  build NAME            Run a program's declared build recipe
  run NAME [ARGS...]    Execute a program and pass arguments through

Flags:
  --workspace PATH|NAME  Select a workspace (overrides BL_WORKSPACE)

Without either selection, use the main Git checkout. Outside Git, set
BL_WORKSPACE or pass --workspace. The selected lake must be active and provide
its bins operation. Builds run only when requested; runs keep the caller's working
directory and pass all arguments after NAME literally, including --help.
Use "botlake bin help COMMAND" for command details.
`,
  "bin list": `Usage:
  botlake bin list [--workspace PATH|NAME]

List declared extension programs as JSON, with each program's name and
description. This does not start or build a program.

${binSelection}`,
  "bin build": `Usage:
  botlake bin build [--workspace PATH|NAME] NAME

Run NAME's declared build recipe in its configured working directory. A bin
without a build recipe cannot be built. Build is explicit; list and run do not
invoke it automatically.

${binSelection}`,
  "bin run": `Usage:
  botlake bin run [--workspace PATH|NAME] NAME [ARGS...]

Execute the declared program in the caller's working directory with inherited
stdin/stdout/stderr and its configured environment. Arguments after NAME pass
through literally, including --help; put --workspace before NAME.

${binSelection}`,
  completions: `Usage:
  botlake completions zsh

Print the zsh completion script to stdout. Source it or redirect it to a file;
generation is offline and does not contact the supervisor.
`,
  "--version": `Usage:
  botlake --version

Print this executable's CLI version, build ID and wire protocol version as JSON. This is offline; use botlake status for the running supervisor and loaded core.
`,
  inspect: `Usage:
  botlake inspect

Show a read-only diagnostic snapshot of the running supervisor, its members,
in-flight invocations, connections, buffers and process custody.
`,
};

export const envSyntax = "usage: botlake env add NAME=VALUE | botlake env remove NAME";

export function helpText(topic: string): string {
  const text = topics[topic];
  if (typeof text !== "string") throw new Error(`unknown help topic: botlake ${topic}`);
  return text;
}

export function writeHelp(topic: string): void {
  process.stdout.write(helpText(topic));
}

export function helpPath(path: string[]): void {
  const [group, leaf] = path;
  if (group === "env") {
    if (path.length === 1 || (path.length === 2 && (leaf === "add" || leaf === "remove"))) {
      writeHelp("env");
      return;
    }
    throw new Error(envSyntax);
  }
  if (path.length === 2 && group === "completions" && leaf === "zsh") {
    writeHelp("completions");
    return;
  }
  if (path.length === 0) {
    writeHelp("");
    return;
  }
  if (group !== undefined && group !== "" && !group.includes(" ")) {
    if (path.length === 1) {
      writeHelp(group);
      return;
    }
    if (path.length === 2 && (group === "lake" || group === "bin")) {
      writeHelp(`${group} ${leaf}`);
      return;
    }
  }
  throw new Error(`unknown help topic: botlake ${path.join(" ")}`);
}

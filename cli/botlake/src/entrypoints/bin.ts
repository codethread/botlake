/** `botlake bin`: list, build and run the programs a lake declares, on the caller's side. */
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getSystemErrorMessage } from "node:util";

import { encodeLine } from "../domain/wire/encode.ts";
import { goQuote } from "../domain/wire/go-value.ts";
import { call } from "./client.ts";
import { parseFlags } from "./flags.ts";
import { helpPath } from "./help.ts";
import { jsonFailure, printFailure, readReply, replyFailure } from "./output.ts";
import { selectWorkspace } from "./workspace.ts";

type Action = "list" | "build" | "run";

interface Plan {
  readonly bin: string;
  readonly runnable: boolean | undefined;
  readonly exec: {
    readonly path: string;
    readonly command: string;
    readonly env: Readonly<Record<string, string>>;
  };
  readonly build: { readonly argv: readonly string[]; readonly cwd: string } | undefined;
}

const usage: Readonly<Record<Action, string>> = {
  list: "usage: botlake bin list [--workspace PATH|NAME]",
  build: "usage: botlake bin build [--workspace PATH|NAME] NAME",
  run: "usage: botlake bin run [--workspace PATH|NAME] NAME [ARGS...]",
};

function isAction(value: string): value is Action {
  return value === "list" || value === "build" || value === "run";
}

type Parsed =
  | { readonly help: readonly string[] }
  | { readonly action: Action; readonly args: string[]; readonly workspace: string | undefined };

/** Help and help-topic errors print as usual; every other failure is raw JSON, as in Go. */
export async function bin(args: string[]): Promise<void> {
  let parsed: Parsed;
  try {
    parsed = parse(args);
  } catch (error) {
    throw jsonFailure(error);
  }
  if ("help" in parsed) {
    helpPath(["bin", ...parsed.help]);
    return;
  }
  try {
    await perform(parsed.action, parsed.args, parsed.workspace);
  } catch (error) {
    throw jsonFailure(error);
  }
}

function parse(args: string[]): Parsed {
  const top = parseFlags(args, { workspace: "string" });
  const [first, ...tail] = top.rest;
  if (top.help || first === undefined) return { help: [] };
  if (first === "help") return { help: tail };
  if (!isAction(first)) throw new Error(`unknown bin command: ${first}`);
  // Go parses the leaf with the same flag set, so a later --workspace replaces an earlier one.
  const leaf = parseFlags(tail, { workspace: "string" });
  if (leaf.help || (first === "list" && leaf.rest.length === 1 && leaf.rest[0] === "help"))
    return { help: [first] };
  const count = leaf.rest.length;
  if (first === "list" ? count !== 0 : first === "build" ? count !== 1 : count === 0)
    throw new Error(usage[first]);
  return {
    action: first,
    args: leaf.rest,
    workspace: leaf.values.workspace ?? top.values.workspace,
  };
}

async function perform(action: Action, args: string[], explicit = ""): Promise<void> {
  const [name = "", ...passthrough] = args;
  const target = selectWorkspace(explicit);
  const input = action === "list" ? { command: "list" } : { command: "plan", name };
  const reply = readReply(await call("invoke", target, { name: "bins", input }));
  if (!reply.ok) throw replyFailure(reply.error);
  if (action === "list") {
    process.stdout.write(reply.result ?? new Uint8Array(0));
    process.stdout.write("\n");
    return;
  }

  const plan = readPlan(reply.result, name);
  const env = environment(plan.exec.env);
  if (action === "build") return build(plan, env);

  if (plan.runnable === false) {
    if (plan.build !== undefined)
      throw new Error(`bin ${plan.bin} is not built; run botlake bin build ${plan.bin}`);
    throw new Error(`bin ${plan.bin} is not executable: ${plan.exec.path}`);
  }
  const path = plan.exec.path === "" ? lookPath(plan.exec.command) : plan.exec.path;
  // Replacing this client keeps the caller's PID, cwd, descriptors, terminal, signals and exit
  // status. The supervisor never owns an interactive bin.
  if (process.execve === undefined)
    throw new Error("process.execve is unavailable in this runtime");
  // Bun ignores SIGPIPE and exec keeps ignored dispositions; a caught signal is reset to default.
  const onPipe = () => {};
  process.on("SIGPIPE", onPipe);
  try {
    process.execve(path, [path, ...passthrough], env);
  } catch (error) {
    process.off("SIGPIPE", onPipe);
    // Exit before the next tick: Bun queues an experimental-feature warning for stderr even when
    // execve fails, and Go prints only the JSON error.
    printFailure(jsonFailure(new Error(errnoMessage(error), { cause: error })));
    process.exit(1);
  }
}

async function build(plan: Plan, env: Record<string, string>): Promise<void> {
  if (plan.build === undefined) throw new Error(`bin ${plan.bin} has no build recipe`);
  const [command = "", ...args] = plan.build.argv;
  const { cwd } = plan.build;
  const failed = (reason: string) => new Error(`bin ${plan.bin} build failed: ${reason}`);
  let file = command;
  try {
    // Go searches the caller's PATH for a bare name; any other path is used as given, from cwd.
    if (!command.includes("/")) file = lookPath(command);
  } catch (error) {
    throw failed(error instanceof Error ? error.message : String(error));
  }
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn([file, ...args], {
      argv0: command,
      cwd,
      env,
      stdio: ["inherit", "inherit", "inherit"],
    });
  } catch (error) {
    throw failed(`fork/exec ${file}: ${errnoMessage(error)}`);
  }
  const code = await child.exited;
  if (child.signalCode !== null) throw failed(`signal: ${goSignal(child.signalCode)}`);
  if (code !== 0) throw failed(`exit status ${code}`);
  process.stdout.write(encodeLine({ operation: "bin build", bin: plan.bin, exit: 0 }));
}

/** Go's lenient `json.Unmarshal` into `binPlan`, then its `validate`. */
function readPlan(raw: Uint8Array | undefined, name: string): Plan {
  const value: unknown = JSON.parse(new TextDecoder().decode(raw ?? new Uint8Array(0)));
  const plan = record(value) ?? {};
  const exec = record(plan["exec"]) ?? {};
  const env = record(exec["env"]);
  const buildRecipe = record(plan["build"]);
  const text = (field: unknown, label: string): string => {
    if (field === undefined || field === null) return "";
    if (typeof field !== "string") throw new Error(`json: bin plan ${label} must be a string`);
    return field;
  };
  const operation = text(plan["operation"], "operation");
  text(plan["description"], "description");
  const result: Plan = {
    bin: text(plan["bin"], "bin"),
    runnable: optionalBoolean(plan["runnable"]),
    exec: {
      path: text(exec["path"], "exec.path"),
      command: text(exec["command"], "exec.command"),
      env: Object.fromEntries(
        Object.entries(env ?? {}).map(([key, field]) => [key, text(field, "exec.env")]),
      ),
    },
    build:
      buildRecipe === undefined
        ? undefined
        : {
            argv: strings(buildRecipe["argv"]),
            cwd: text(buildRecipe["cwd"], "build.cwd"),
          },
  };
  const { path, command } = result.exec;
  if (
    operation !== "bins plan" ||
    result.bin !== name ||
    env === undefined ||
    (path === "") === (command === "")
  )
    throw new Error("malformed bin plan");
  if (path !== "" && (!isAbsolute(path) || result.runnable === undefined))
    throw new Error("bin path must be absolute and include runnable status");
  if (command !== "" && (/[/\\]/u.test(command) || result.runnable !== undefined))
    throw new Error("bin command must be a bare executable name");
  for (const [key, field] of Object.entries(result.exec.env))
    if (key === "" || /[=\0]/u.test(key) || field.includes("\0"))
      throw new Error("invalid bin environment");
  if (result.build !== undefined) {
    if (result.build.argv.length === 0 || !isAbsolute(result.build.cwd))
      throw new Error("invalid bin build recipe");
    if (result.build.argv.includes("")) throw new Error("empty bin build argument");
  }
  return result;
}

/** A JSON object, or undefined for null or absence (Go's nil). Anything else is a type error. */
function record(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("json: bin plan field must be an object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a parsed JSON object.
  return value as Record<string, unknown>;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error("json: bin plan runnable must be a boolean");
  return value;
}

function strings(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Error("json: bin plan build.argv must be an array of strings");
  return value;
}

/** The caller's environment with the plan's overlay, keys in Go's bytewise order. */
function environment(overlay: Readonly<Record<string, string>>): Record<string, string> {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) values.set(key, value);
  for (const [key, value] of Object.entries(overlay)) values.set(key, value);
  return Object.fromEntries(
    [...values].toSorted(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
  );
}

/** Go's `exec.LookPath` for a bare name against the caller's PATH, with its `ErrDot` rule. */
function lookPath(command: string): string {
  const search = process.env["PATH"] ?? "";
  // Go's filepath.SplitList: an empty PATH has no entries; an empty entry of a longer one is ".".
  for (const entry of search === "" ? [] : search.split(":")) {
    const candidate = join(entry === "" ? "." : entry, command);
    if (!executable(candidate)) continue;
    if (!isAbsolute(candidate))
      throw new Error(
        `exec: ${goQuote(command)}: cannot run executable found relative to current directory`,
      );
    return candidate;
  }
  throw new Error(`exec: ${goQuote(command)}: executable file not found in $PATH`);
}

function executable(path: string): boolean {
  try {
    if (statSync(path).isDirectory()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A failed system call as Go's `syscall.Errno` prints it. */
function errnoMessage(error: unknown): string {
  if (error instanceof Error && "errno" in error && typeof error.errno === "number")
    return getSystemErrorMessage(error.errno < 0 ? error.errno : -error.errno);
  return error instanceof Error ? error.message : String(error);
}

/** Go's signal names (`syscall.Signal.String`) for the signals a build is likely to die from. */
function goSignal(signal: NodeJS.Signals | number): string {
  if (typeof signal === "number") return `signal ${signal}`;
  const names: Partial<Record<NodeJS.Signals, string>> = {
    SIGHUP: "hangup",
    SIGINT: "interrupt",
    SIGQUIT: "quit",
    SIGABRT: process.platform === "darwin" ? "abort trap" : "aborted",
    SIGKILL: "killed",
    SIGSEGV: "segmentation fault",
    SIGPIPE: "broken pipe",
    SIGTERM: "terminated",
    SIGBUS: "bus error",
  };
  return names[signal] ?? signal;
}

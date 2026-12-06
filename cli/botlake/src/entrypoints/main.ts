import completions from "../../../internal/app/completions.zsh" with { type: "text" };
import { relay } from "./client.ts";
import { parseFlags } from "./flags.ts";
import { envSyntax, helpPath, writeHelp } from "./help.ts";
import { printFailure } from "./output.ts";
import { versionLine } from "./version.ts";
import { selectWorkspace } from "./workspace.ts";

function isHelp(arg: string | undefined): boolean {
  return arg === "help" || arg === "--help" || arg === "-h";
}

function warnAudience(write: (line: string) => void = (line) => process.stderr.write(line)): void {
  if (process.env["BL_AUDIENCE"] !== undefined)
    write(
      "warning: BL_AUDIENCE is set at lake startup; it is session-scoped, not a lake default, and will be removed from managed agent launches\n",
    );
}

async function lake(args: string[]): Promise<void> {
  const [action, ...tail] = args;
  if (action === undefined || (tail.length === 0 && isHelp(action))) {
    writeHelp("lake");
    return;
  }
  if (action === "help") {
    helpPath(["lake", ...tail]);
    return;
  }
  if (action === "eval") return (await import("./eval.ts")).evaluate(tail);
  if (action === "list") {
    if (tail.length === 1 && isHelp(tail[0])) {
      writeHelp("lake list");
      return;
    }
    if (tail.length > 0) throw new Error("usage: botlake lake list");
    return relay("lake-list");
  }
  if (!["start", "restart", "stop", "info", "status"].includes(action))
    throw new Error(`unknown lake command: ${action}`);
  const { values, rest, help } = parseFlags(tail, {
    workspace: "string",
    ...(action === "start" ? { install: "boolean" as const } : {}),
  });
  if (help || (rest.length === 1 && rest[0] === "help")) {
    writeHelp(`lake ${action}`);
    return;
  }
  if (rest.length > 0) throw new Error("select a workspace with --workspace PATH|NAME");
  const target = selectWorkspace(values.workspace);
  if (action === "start" || action === "restart") {
    warnAudience();
    return relay(values.install === true ? "lake-install-start" : `lake-${action}`, target, {
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    });
  }
  return relay(`lake-${action}`, target);
}

async function env(args: string[]): Promise<void> {
  const [action, value] = args;
  if (args.length === 0 || (args.length === 1 && isHelp(action))) {
    writeHelp("env");
    return;
  }
  if (action === "help") {
    helpPath(["env", ...args.slice(1)]);
    return;
  }
  if (args.length !== 2 || (action !== "add" && action !== "remove") || value === undefined)
    throw new Error(envSyntax);
  if (value === "--help" || value === "-h") {
    writeHelp("env");
    return;
  }
  if (action === "remove") return relay("env-remove", "", { name: value });
  const equals = value.indexOf("=");
  if (equals < 0) throw new Error("usage: botlake env add NAME=VALUE");
  return relay("env-add", "", { name: value.slice(0, equals), value: value.slice(equals + 1) });
}

async function run([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case undefined:
    case "-h":
    case "--help": {
      writeHelp("");
      return;
    }
    case "help": {
      helpPath(args);
      return;
    }
    case "--version":
      if (args.length > 0) throw new Error("usage: botlake --version");
      process.stdout.write(versionLine());
      return;
    case "completions":
      if (
        (args.length === 1 && isHelp(args[0])) ||
        (args.length === 2 && args[0] === "zsh" && isHelp(args[1]))
      ) {
        writeHelp("completions");
        return;
      }
      if (args.length !== 1 || args[0] !== "zsh") throw new Error("usage: botlake completions zsh");
      process.stdout.write(completions);
      return;
    case "init":
      return (await import("./init.ts")).initWorkspace(args);
    case "start":
      if (args.length === 1 && isHelp(args[0])) {
        writeHelp(command);
        return;
      }
      if (args.length > 0) throw new Error("usage: botlake start (foreground daemon)");
      // oxlint-disable-next-line no-restricted-imports -- the one lazy edge into the supervisor graph.
      process.exitCode = await (await import("./start.ts")).start(warnAudience);
      return;
    case "status":
    case "stop":
    case "restart-host":
    case "host-status":
    case "inspect":
      if (args.length === 1 && isHelp(args[0])) {
        writeHelp(command);
        return;
      }
      if (args.length > 0) throw new Error(`usage: botlake ${command}`);
      return relay(command);
    case "lake":
      return lake(args);
    case "env":
      return env(args);
    case "bin":
      return (await import("./bin.ts")).bin(args);
    default:
      throw new Error(`unknown Botlake command: ${command}`);
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  printFailure(error);
  process.exitCode = 1;
}

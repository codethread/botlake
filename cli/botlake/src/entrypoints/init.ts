import { constants, promises as fs } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { getSystemErrorMessage } from "node:util";

import * as Result from "effect/Result";

import { encodeLine, encodeValue } from "../domain/wire/encode.ts";
import { decodeString, isNull, isString, scan, slice } from "../domain/wire/json.ts";
import { parseFlags } from "./flags.ts";
import { writeHelp } from "./help.ts";
import { indentJSON } from "./output.ts";
import { callerCwd, selectWorkspace } from "./workspace.ts";

const { lstat, mkdir, readFile, readlink, stat, writeFile } = fs;

const core = "@botlake/core";
const batteries = "@botlake/extension-batteries";
const coreArchive =
  "https://raw.githubusercontent.com/codethread/botlake/fd8044ef4d340b50d02120eff285136b5aea6ced/vendor/botlake-cutover/botlake-core-0.2.0.tgz";
const bunfig = `[install]
linker = "isolated"
minimumReleaseAge = 604800 # 7 days
minimumReleaseAgeExcludes = [
  "${core}",
  "${batteries}",
]
`;
const installCommand = "bun install --frozen-lockfile";

export async function initWorkspace(args: string[]): Promise<void> {
  const { values, rest, help } = parseFlags(args, { workspace: "string", name: "string" });
  if (help || (rest.length === 1 && rest[0] === "help")) {
    writeHelp("init");
    return;
  }
  if (rest.length > 0) throw new Error("usage: botlake init [--workspace DIR] [--name NAME]");

  const workspace = await canonical(selectWorkspace(values.workspace));
  const lock = await exists(join(workspace, "bun.lock"));
  const rootBunfig = await exists(join(workspace, "bunfig.toml"));
  process.stderr.write(`${bunGuidance(lock, rootBunfig)}\n`);

  const config = join(workspace, ".botlake");
  const packageFile = join(config, "package.json");
  const raw = await readOptionalFile(packageFile);
  const manifest =
    raw === undefined
      ? new Map(Object.entries({ private: encodeValue(true), type: encodeValue("module") }))
      : new Map(
          readObject(raw, "map[string]json.RawMessage", ".botlake/package.json must be an object"),
        );

  const lakeFile = join(config, "lake.ts");
  const explicitName = values.name ?? "";
  const last = basename(workspace);
  const base = last === "" ? workspace : last;
  if (await exists(lakeFile)) {
    if (explicitName !== "") {
      throw new Error("workspace already exists; edit .botlake/lake.ts to change its name");
    }
    process.stdout.write(encodeLine({ created: false, name: base, workspace }));
    return;
  }

  const name = explicitName === "" ? base : explicitName;
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(name)) {
    throw new Error(
      "invalid workspace name; pass --name starting with a letter, followed by letters, digits, underscores or hyphens",
    );
  }

  addDependencies(manifest);
  await mkdir(config, { recursive: true, mode: 0o755 }).catch((error: unknown) => {
    throw fileFailure(error, "mkdir", config);
  });
  await updateIgnore(join(config, ".gitignore"));
  await writeConfig(join(config, "bunfig.toml"), bunfig, "wx", true);
  await writeConfig(
    packageFile,
    formatManifest(manifest),
    raw === undefined ? "wx" : constants.O_WRONLY | constants.O_TRUNC,
  );

  const nameField = explicitName === "" ? "" : ` name: ${JSON.stringify(name)},`;
  const lakeSource = `import { createLake } from "${core}";
import { batteries } from "${batteries}";

export const lake = createLake({${nameField} extensions: [batteries()] });
`;
  await writeConfig(lakeFile, lakeSource);
  if (!lock) await install(config);
  process.stdout.write(encodeLine({ created: true, name, workspace }));
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function fileFailure(error: unknown, operation: string, path: string): Error {
  if (error instanceof Error) {
    if ("errno" in error && typeof error.errno === "number" && error.errno < 0) {
      const syscall =
        "syscall" in error && typeof error.syscall === "string" && error.syscall !== "posix_spawn"
          ? error.syscall
          : operation;
      const message = hasCode(error, "EISDIR")
        ? "is a directory"
        : getSystemErrorMessage(error.errno);
      return new Error(`${syscall} ${path}: ${message}`, { cause: error });
    }
    return error;
  }
  return new Error(String(error));
}

/** Go cleans the caller's path first, then follows links without normalizing component case. */
async function canonical(path: string): Promise<string> {
  let pending = isAbsolute(path) ? normalize(path) : resolve(callerCwd(), path);
  if (pending.endsWith("/")) pending = pending.slice(0, -1);
  let resolved = "/";
  let links = 0;
  for (;;) {
    const start = pending.search(/[^/]/u);
    if (start < 0) return resolved;
    const end = pending.indexOf("/", start);
    const component = end < 0 ? pending.slice(start) : pending.slice(start, end);
    pending = end < 0 ? "" : pending.slice(end);
    if (component === ".") continue;
    if (component === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const next = join(resolved, component);
    const entry = await lstat(next).catch((error: unknown) => {
      throw fileFailure(error, "lstat", next);
    });
    if (!entry.isSymbolicLink()) {
      if (!entry.isDirectory() && pending !== "") throw new Error("not a directory");
      resolved = next;
      continue;
    }
    links += 1;
    if (links > 255) throw new Error("EvalSymlinks: too many links");
    const target = await readlink(next).catch((error: unknown) => {
      throw fileFailure(error, "readlink", next);
    });
    if (isAbsolute(target)) resolved = "/";
    // A link target's `..` applies after any preceding link, unlike the caller's path.
    pending = target + pending;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw fileFailure(error, "stat", path);
  }
}

async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw fileFailure(error, "open", path);
  }
}

async function writeConfig(
  path: string,
  content: string | Buffer,
  flag: "w" | "wx" | number = "w",
  preserve = false,
): Promise<void> {
  try {
    await writeFile(path, content, { flag, mode: 0o644 });
  } catch (error) {
    if (!preserve || !hasCode(error, "EEXIST")) throw fileFailure(error, "open", path);
  }
}

function bunGuidance(lock: boolean, rootBunfig: boolean): string {
  if (lock) {
    const found = rootBunfig ? "Root bun.lock and bunfig.toml found." : "Root bun.lock found.";
    const policy = rootBunfig
      ? "Extend the root bunfig.toml install policy as needed."
      : "No root bunfig.toml found; consider adding one to configure repository-wide installs.";
    return `${found} Skipping installation: run ${installCommand} in .botlake yourself, or add .botlake to the root package.json workspaces and run bun install from the root. ${policy}`;
  }
  return rootBunfig
    ? "No root bun.lock found; root bunfig.toml found. Extend its install policy as needed."
    : "No root bun.lock and no root bunfig.toml found.";
}

function jsonType(bytes: Uint8Array): string {
  const byte = bytes[0];
  if (byte === 0x5b) return "array";
  if (byte === 0x7b) return "object";
  if (byte === 0x22) return "string";
  if (byte === 0x74 || byte === 0x66) return "bool";
  return "number";
}

function readObject(raw: Uint8Array, type: string, nullMessage: string): [string, Uint8Array][] {
  const result = scan(raw);
  if (Result.isFailure(result)) {
    const { message } = result.failure;
    if (message === "unexpected end of JSON input") {
      throw new Error(
        raw.every((byte) => byte === 0x20 || byte === 9 || byte === 10 || byte === 13)
          ? "EOF"
          : "unexpected EOF",
      );
    }
    throw new Error(message);
  }
  const { members, value } = result.success;
  if (isNull(raw, value)) throw new Error(nullMessage);
  if (members === undefined) {
    throw new Error(
      `json: cannot unmarshal ${jsonType(slice(raw, value))} into Go value of type ${type}`,
    );
  }
  return members.map((member) => [member.name, slice(raw, member.value)]);
}

function addDependencies(manifest: Map<string, Uint8Array>): void {
  const raw = manifest.get("dependencies");
  const dependencies = new Map<string, string>();
  if (raw !== undefined) {
    for (const [key, value] of readObject(
      raw,
      "map[string]string",
      "package dependencies must be an object",
    )) {
      const span = { start: 0, end: value.length };
      if (isNull(value, span)) dependencies.set(key, "");
      else if (isString(value, span)) dependencies.set(key, decodeString(value, span));
      else
        throw new Error(`json: cannot unmarshal ${jsonType(value)} into Go value of type string`);
    }
  }
  if (!dependencies.has(core)) {
    dependencies.set(core, coreArchive);
    const rawOverrides = manifest.get("overrides");
    const overrides =
      rawOverrides === undefined
        ? new Map<string, Uint8Array>()
        : new Map(
            readObject(
              rawOverrides,
              "map[string]json.RawMessage",
              "package overrides must be an object",
            ),
          );
    if (!overrides.has(core)) overrides.set(core, encodeValue(coreArchive));
    manifest.set("overrides", encodeValue(Object.fromEntries(overrides)));
  }
  if (!dependencies.has(batteries)) dependencies.set(batteries, "0.2.0");
  manifest.set("dependencies", encodeValue(Object.fromEntries(dependencies)));
}

function formatManifest(manifest: Map<string, Uint8Array>): string {
  const json = new TextDecoder().decode(encodeValue(Object.fromEntries(manifest)));
  // These characters can only occur inside strings in the validated values.
  const escaped = json.replaceAll(
    /[<>&\u2028\u2029]/gu,
    (char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
  return `${indentJSON(Buffer.from(escaped))}\n`;
}

async function updateIgnore(path: string): Promise<void> {
  const existing = (await readOptionalFile(path)) ?? Buffer.alloc(0);
  const lines = new Set(
    existing
      .toString()
      .split("\n")
      .map((line) => line.replaceAll(/^\p{White_Space}+|\p{White_Space}+$/gu, "")),
  );
  const patterns = ["/node_modules/", "/world.db*"].filter((pattern) => !lines.has(pattern));
  const chunks = [existing];
  if (patterns.length > 0) {
    if (existing.length > 0 && existing.at(-1) !== 0x0a) chunks.push(Buffer.from("\n"));
    chunks.push(Buffer.from(`${patterns.join("\n")}\n`));
  }
  await writeConfig(path, Buffer.concat(chunks));
}

/** Look up Bun in the caller's PATH, rejecting relative executables as Go's exec does. */
function findBun(): string {
  const path = process.env["PATH"] ?? "";
  if (path !== "") {
    for (const dir of path.split(delimiter)) {
      if (Bun.which("bun", { PATH: normalize(dir) }) === null) continue;
      if (!isAbsolute(dir))
        throw new Error('exec: "bun": cannot run executable found relative to current directory');
      return join(dir, "bun");
    }
  }
  throw new Error('exec: "bun": executable file not found in $PATH');
}

// Go uses syscall.Signal.String(), whose Darwin spellings differ from Linux.
const darwin = process.platform === "darwin";
const signalDescriptions: Readonly<Record<string, string>> = {
  SIGHUP: "hangup",
  SIGINT: "interrupt",
  SIGQUIT: "quit",
  SIGILL: "illegal instruction",
  SIGTRAP: darwin ? "trace/BPT trap" : "trace/breakpoint trap",
  SIGABRT: darwin ? "abort trap" : "aborted",
  SIGEMT: "EMT trap",
  SIGBUS: "bus error",
  SIGFPE: "floating point exception",
  SIGKILL: "killed",
  SIGUSR1: "user defined signal 1",
  SIGSEGV: "segmentation fault",
  SIGUSR2: "user defined signal 2",
  SIGPIPE: "broken pipe",
  SIGALRM: "alarm clock",
  SIGTERM: "terminated",
  SIGSTKFLT: "stack fault",
  SIGXCPU: darwin ? "cputime limit exceeded" : "CPU time limit exceeded",
  SIGXFSZ: darwin ? "filesize limit exceeded" : "file size limit exceeded",
  SIGVTALRM: "virtual timer expired",
  SIGPROF: "profiling timer expired",
  SIGIO: "I/O possible",
  SIGPWR: "power failure",
  SIGSYS: "bad system call",
};

function startInstaller(cwd: string) {
  const executable = findBun();
  try {
    return Bun.spawn([executable, "install", "--frozen-lockfile"], {
      cwd,
      env: { ...process.env, PWD: cwd },
      stdin: "ignore",
      stdout: process.stderr.fd,
      stderr: "inherit",
    });
  } catch (error) {
    throw fileFailure(error, "fork/exec", executable);
  }
}

async function install(cwd: string): Promise<void> {
  try {
    const child = startInstaller(cwd);
    const code = await child.exited;
    if (code !== 0) {
      const signal = child.signalCode;
      if (signal === null) throw new Error(`exit status ${code}`);
      throw new Error(`signal: ${signalDescriptions[signal] ?? `signal ${code - 128}`}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `workspace configuration created, but ${installCommand} in ${cwd} failed: ${message}; fix the install error and rerun that command in .botlake`,
      { cause: error },
    );
  }
}

/** Go's path lookup, canonicalisation and file errors, shared by the supervisor and admin commands. */
import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { getSystemErrorMessage } from "node:util";

import { goQuote } from "../domain/wire/go-value.ts";

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** A Node file error as Go's `*fs.PathError` prints it: `op path: message`. */
export function fileFailure(error: unknown, operation: string, path: string): Error {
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

/**
 * Go's `filepath.Abs` against `cwd`, then `filepath.EvalSymlinks`, with Go's errors. Go cleans the
 * caller's path first, then follows links without normalizing component case.
 */
export function canonical(path: string, cwd: string): string {
  let pending = isAbsolute(path) ? normalize(path) : resolve(cwd, path);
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
    const entry = attempt(() => lstatSync(next), "lstat", next);
    if (!entry.isSymbolicLink()) {
      if (!entry.isDirectory() && pending !== "") throw new Error("not a directory");
      resolved = next;
      continue;
    }
    links += 1;
    if (links > 255) throw new Error("EvalSymlinks: too many links");
    const target = attempt(() => readlinkSync(next), "readlink", next);
    if (isAbsolute(target)) resolved = "/";
    // A link target's `..` applies after any preceding link, unlike the caller's path.
    pending = target + pending;
  }
}

/**
 * Go's `exec.LookPath` for a bare name against `path`: the first executable match decides, and a
 * match found relative to the working directory is refused (Go's `ErrDot`).
 */
export function lookPath(command: string, path: string | undefined): string {
  const search = path ?? "";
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

function attempt<A>(read: () => A, operation: string, path: string): A {
  try {
    return read();
  } catch (error) {
    throw fileFailure(error, operation, path);
  }
}

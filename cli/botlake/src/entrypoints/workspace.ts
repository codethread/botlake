import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { loadNative } from "../adapters/native.ts";

/** Explicit targets can be published names; only Git discovery needs the addon. */
export function selectWorkspace(explicit = ""): string {
  if (explicit !== "") return explicit;
  const env = process.env["BL_WORKSPACE"];
  if (env !== undefined && env !== "") return env;
  return loadNative().defaultWorkspace("", "");
}

/** Go's os.Getwd keeps a logical PWD only when it identifies the current directory. */
export function callerCwd(): string {
  const pwd = process.env["PWD"];
  if (pwd !== undefined && isAbsolute(pwd)) {
    const dot = statSync(".", { bigint: true });
    try {
      const logical = statSync(pwd, { bigint: true });
      if (dot.dev === logical.dev && dot.ino === logical.ino) return pwd;
    } catch {
      // An inaccessible PWD cannot identify the caller; use getcwd below.
    }
  }
  return process.cwd();
}

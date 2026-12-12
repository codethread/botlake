import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, relative } from "node:path";

import type { OxlintConfig } from "oxlint";

const root = resolve(import.meta.dirname, "..");
const pendingFile = "tooling/effect-pending.txt";
const boundariesFile = "tooling/effect-boundaries.txt";
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

function lines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function validatePath(path: string): void {
  if (
    !/^(?:packages|extensions|plugins|\.botlake)\/[\w./-]+\.(?:[cm]?[jt]sx?)$/u.test(path) ||
    path.split("/").some((part) => part === ".." || part === ".")
  )
    throw new Error(`Unsafe or non-authored policy path: ${path}`);
  const absolute = resolve(root, path);
  if (
    relative(root, absolute) !== path ||
    !existsSync(absolute) ||
    !statSync(absolute).isFile() ||
    realpathSync(absolute) !== absolute
  )
    throw new Error(`Policy path must be a canonical regular file: ${path}`);
}

function entries(text: string): Set<string> {
  const paths = new Set<string>();
  for (const path of lines(text)) {
    if (paths.has(path)) throw new Error(`Duplicate Effect pending path: ${path}`);
    validatePath(path);
    paths.add(path);
  }
  return paths;
}

function historicalEntries(text: string): Set<string> {
  return new Set(lines(text));
}

function assertShrinks(before: Set<string>, after: Set<string>): void {
  for (const path of after)
    if (!before.has(path)) throw new Error(`Effect pending list must only shrink: ${path}`);
}

if (git("rev-parse", "--is-shallow-repository").trim() !== "false")
  throw new Error("The Effect pending ratchet needs complete Git history");
const head = git("rev-parse", "HEAD").trim();
if (git("for-each-ref", "--format=%(refname)", "refs/heads/main").trim() === "")
  throw new Error("Effect ratchet needs a local main branch with full history");
const main = git("rev-parse", "main").trim();
const base =
  head === main ? git("rev-parse", "HEAD^").trim() : git("merge-base", "HEAD", "main").trim();
export const pending = entries(readFileSync(resolve(root, pendingFile), "utf8"));

if (
  /^[ \t]*(?:\[{1,2}[ \t]*(?:test|"test"|'test')[ \t]*(?:\.|\])|(?:test|"test"|'test')[ \t]*(?:\.|=))/mu.test(
    readFileSync(resolve(root, "bunfig.toml"), "utf8"),
  )
)
  throw new Error("bunfig.toml cannot contain test settings");

// Inline suppressions are refused everywhere except in sources still on the pending list: there,
// directives already at the comparison base are finite debt and no new one may appear.
const directivePattern =
  /(?:\/\/|\/\*)\s*(?:(?:oxlint|eslint)-disable|@ts-(?:ignore|nocheck)\b)[^\n]*/gu;
const sourceFiles = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
  .split("\0")
  .filter((path) => /\.[cm]?[jt]sx?$/u.test(path));
const refused: string[] = [];
for (const path of sourceFiles) {
  if (!existsSync(resolve(root, path))) continue;
  const directives = readFileSync(resolve(root, path), "utf8").match(directivePattern) ?? [];
  if (directives.length === 0) continue;
  const debt = pending.has(path) && git("ls-tree", "--name-only", base, "--", path).trim() !== "";
  const old: string[] = debt
    ? [...(git("show", `${base}:${path}`).match(directivePattern) ?? [])]
    : [];
  for (const directive of directives) {
    const index = old.indexOf(directive);
    if (index < 0) refused.push(`${path}: ${directive}`);
    else old.splice(index, 1);
  }
}
if (refused.length > 0) throw new Error(`New inline suppressions:\n${refused.join("\n")}`);

const baseHasList = git("ls-tree", "--name-only", base, "--", pendingFile).trim() !== "";
if (baseHasList) assertShrinks(historicalEntries(git("show", `${base}:${pendingFile}`)), pending);

const asyncMessage =
  "Use Effect composition instead of raw Promise, timer or unmanaged fiber operations.";
export const strictGlobals = [
  "AbortController",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "globalThis",
].map((name) => ({ name, message: asyncMessage }));
strictGlobals.push({ name: "console", message: "Use Effect.log and its siblings." });

export const strictProperties = [
  ...["all", "allSettled", "any", "race", "reject", "resolve", "withResolvers"].map((property) => ({
    object: "Promise",
    property,
    message: asyncMessage,
  })),
  ...["forkChild", "forkIn", "forkScoped", "forkDetach"].map((property) => ({
    object: "Effect",
    property,
    message: "Own background work in a scoped FiberSet.",
  })),
  ...["promise", "callback", "uninterruptible", "uninterruptibleMask"].map((property) => ({
    object: "Effect",
    property,
    message: asyncMessage,
  })),
  {
    object: "Stream",
    property: "fromAsyncIterable",
    message:
      "Stream.fromAsyncIterable can wait on close before aborting; use an interruption-safe boundary.",
  },
  { object: "Bun", property: "sleep", message: asyncMessage },
  { object: "Bun", property: "sleepSync", message: asyncMessage },
  { object: "AbortSignal", property: "timeout", message: asyncMessage },
];

const boundaries = lines(readFileSync(resolve(root, boundariesFile), "utf8"));
if (
  new Set(boundaries).size !== boundaries.length ||
  boundaries.some((row, index) => index > 0 && row <= (boundaries[index - 1] ?? ""))
)
  throw new Error("Effect boundary rows must be unique and sorted");
export const boundaryOverrides = boundaries.map((row) => boundaryOverride(row));

function boundaryOverride(row: string): NonNullable<OxlintConfig["overrides"]>[number] {
  const [path, role, extra] = row.split(" ");
  if (path === undefined || role === undefined || extra !== undefined)
    throw new Error(`Invalid boundary: ${row}`);
  validatePath(path);
  if (role === "core-bun-unix-http" && path === "packages/core/src/runtime/bun-unix-http.ts")
    return { files: [path], rules: {} };
  if (
    (role === "zod-abi" && path === "plugins/paseo/shared/lookup.ts") ||
    (role === "core-r1-zod" && path === "packages/core/src/compat-r1.ts")
  )
    return { files: [path], rules: { "lake-policy/no-zod": "off" as const } };
  if (role === "peer-foreign" && path === "packages/core/src/runtime/peer-socket.ts")
    return {
      files: [path],
      rules: {
        "no-restricted-properties": [
          "error",
          ...strictProperties.filter(
            ({ object, property }) => object !== "Effect" || property !== "callback",
          ),
        ],
      },
    };
  if (role === "peer-foreign" && path === "packages/core/src/runtime/foreign.ts")
    return {
      files: [path],
      rules: {
        "no-restricted-globals": [
          "error",
          ...strictGlobals.filter(({ name }) => name !== "AbortController"),
        ],
      },
    };
  if (
    role === "core-invocation-interop" &&
    path === "packages/core/src/runtime/invocation-interop.ts"
  )
    return {
      files: [path],
      rules: {
        "effecttsgo/async-function": "off" as const,
        "effecttsgo/new-promise": "off" as const,
        "no-restricted-globals": [
          "error",
          ...strictGlobals.filter(({ name }) => name !== "AbortController"),
        ],
        "no-restricted-properties": [
          "error",
          ...strictProperties.filter(
            ({ object, property }) =>
              object !== "Promise" || !["resolve", "reject"].includes(property),
          ),
        ],
      },
    };
  if (role === "core-bridge" && path.startsWith("packages/core/src/"))
    return {
      files: [path],
      rules: {
        "lake-policy/no-effect-run": "off" as const,
        "effecttsgo/async-function": "off" as const,
        "effecttsgo/new-promise": "off" as const,
      },
    };
  if (role === "wake-clock" && path === "packages/core/src/wakes/clock.ts")
    return {
      files: [path],
      rules: {
        "no-restricted-globals": [
          "error",
          ...strictGlobals.filter(({ name }) => name !== "setTimeout" && name !== "clearTimeout"),
        ],
      },
    };
  if (role === "diary-promise" && path.startsWith("extensions/diary/src/"))
    return {
      files: [path],
      rules: {
        "effecttsgo/async-function": "off" as const,
        "effecttsgo/new-promise": "off" as const,
      },
    };
  throw new Error(`Unknown Effect boundary: ${row}`);
}

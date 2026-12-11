import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, relative } from "node:path";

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

// Existing directives at the comparison base are finite debt; newly authored code cannot add any.
const directivePattern =
  /(?:\/\/|\/\*)\s*(?:(?:oxlint|eslint)-disable|@ts-(?:ignore|nocheck)\b)[^\n]*/gu;
const sourceFiles = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
  .split("\0")
  .filter(Boolean);
for (const path of sourceFiles) {
  const unit =
    /[._](?:test|spec)\.[cm]?[jt]sx?$/u.test(path) &&
    !/^(?:tests\/blackbox|cli\/botlake\/test\/contract)\//u.test(path);
  const authored =
    /^(?:(?:packages|extensions|plugins|\.botlake)\/|cli\/botlake\/src\/).+\.(?:[cm]?[jt]sx?)$/u.test(
      path,
    ) && !/(?:^|\/)(?:tests?|fixtures)\//u.test(path);
  if ((!unit && !authored) || !existsSync(resolve(root, path))) continue;
  const directives = readFileSync(resolve(root, path), "utf8").match(directivePattern) ?? [];
  if (directives.length === 0) continue;
  const existed =
    (unit || pending.has(path) || path.startsWith("cli/botlake/src/")) &&
    git("ls-tree", "--name-only", base, "--", path).trim() !== "";
  const old: string[] = existed
    ? [...(git("show", `${base}:${path}`).match(directivePattern) ?? [])]
    : [];
  for (const directive of directives) {
    const index = old.indexOf(directive);
    if (index < 0) throw new Error(`New inline suppression in ${path}: ${directive}`);
    old.splice(index, 1);
  }
}

const baseHasList = git("ls-tree", "--name-only", base, "--", pendingFile).trim() !== "";
if (baseHasList) assertShrinks(historicalEntries(git("show", `${base}:${pendingFile}`)), pending);

const boundaries = lines(readFileSync(resolve(root, boundariesFile), "utf8"));
if (
  new Set(boundaries).size !== boundaries.length ||
  boundaries.some((row, index) => index > 0 && row <= (boundaries[index - 1] ?? ""))
)
  throw new Error("Effect boundary rows must be unique and sorted");
export const boundaryOverrides = boundaries.map((row) => {
  const [path, role, extra] = row.split(" ");
  if (path === undefined || role === undefined || extra !== undefined)
    throw new Error(`Invalid boundary: ${row}`);
  validatePath(path);
  if (role === "zod-abi" && path === "plugins/paseo/shared/lookup.ts")
    return { files: [path], rules: { "lake-policy/no-zod": "off" as const } };
  if (role === "core-bridge" && path.startsWith("packages/core/src/"))
    return {
      files: [path],
      rules: {
        "lake-policy/no-effect-run": "off" as const,
        "effecttsgo/async-function": "off" as const,
        "effecttsgo/new-promise": "off" as const,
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
});

import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** How every Bun executable is compiled; the blackbox suite proves the autoload flags hold. */
export const bunCompileFlags = [
  "--compile",
  "--bytecode",
  "--format=esm",
  // Compiled executables otherwise read .env and bunfig.toml from the working directory.
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

export async function buildCli(
  destination: string,
  profile: "dev" | "release" = "release",
  addonSnapshot?: string,
) {
  const output = resolve(destination);
  await mkdir(output, { recursive: true });
  const { bl, addon } = await buildRust([profile === "release" ? "--release" : "--quiet"]);
  if (addonSnapshot !== undefined) {
    await mkdir(dirname(resolve(addonSnapshot)), { recursive: true });
    await copyFile(addon, resolve(addonSnapshot));
  }
  await run(["install", "-m", "755", bl, join(output, "bl")], root);
  // Both CLIs use the same build ID, stamped by bl.
  const version: unknown = JSON.parse(await run([bl, "--version"], root));
  if (
    !record(version) ||
    typeof version["cli_build_id"] !== "string" ||
    version["cli_build_id"] === ""
  )
    throw new Error("bl --version did not report a cli_build_id");
  const buildId = version["cli_build_id"];
  await buildBunSupervisor(output, addon, buildId);
}

/** Build the candidate supervisor without building the bl client. */
export async function buildSupervisor(destination: string, buildId: string): Promise<void> {
  const output = resolve(destination);
  await mkdir(output, { recursive: true });
  const { addon } = await cargoBuild(["-p", "botlake-node", "--release", "--quiet"]);
  if (addon === undefined) throw new Error("Cargo did not report the botlake_node cdylib");
  await buildBunSupervisor(output, addon, buildId);
}

export async function buildRust(flags: string[]) {
  const { bl, addon } = await cargoBuild(["--workspace", ...flags]);
  if (bl === undefined || addon === undefined)
    throw new Error("Cargo did not report both the bl executable and the botlake_node cdylib");
  return { bl, addon };
}

async function cargoBuild(flags: string[]) {
  return artifacts(
    await run(
      ["cargo", "build", "--locked", "--message-format=json-render-diagnostics", ...flags],
      join(root, "cli"),
    ),
  );
}

/** Embed the specified build's addon, without publishing it to a shared source or modules directory. */
export async function compileNativeBun(
  entry: string | string[],
  output: string,
  addon: string,
  flags: string[] = [],
) {
  const stage = await mkdtemp(join(tmpdir(), "botlake-addon-"));
  try {
    await copyFile(addon, join(stage, "botlake-native.node"));
    await run(
      [
        process.execPath,
        "build",
        ...bunCompileFlags,
        ...flags,
        "--outfile",
        output,
        ...[entry].flat(),
      ],
      join(root, "cli/botlake"),
      { ...process.env, NODE_PATH: stage },
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildBunSupervisor(output: string, addon: string, buildId: string): Promise<void> {
  const cwd = join(root, "cli/botlake");
  if (!existsSync(join(cwd, "node_modules")))
    throw new Error(
      "Supervisor dependencies are missing; run `mise run bootstrap` from the repository root",
    );
  await compileNativeBun("src/entrypoints/main.ts", join(output, "botlake"), addon, [
    "--define",
    `BOTLAKE_BUILD_ID=${JSON.stringify(buildId)}`,
  ]);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function artifacts(messages: string): { bl: string | undefined; addon: string | undefined } {
  let bl: string | undefined;
  let addon: string | undefined;
  for (const line of messages.trimEnd().split("\n")) {
    const message: unknown = JSON.parse(line);
    if (!record(message) || message["reason"] !== "compiler-artifact") continue;
    const { target, executable, filenames } = message;
    if (!record(target)) continue;
    const { name, crate_types: types } = target;
    if (!Array.isArray(types)) continue;
    if (name === "bl" && types.includes("bin") && typeof executable === "string") bl = executable;
    if (name === "botlake_node" && types.includes("cdylib") && Array.isArray(filenames)) {
      const libraries = filenames.filter(
        (f): f is string => typeof f === "string" && /\.(dylib|so)$/u.test(f),
      );
      if (libraries.length !== 1)
        throw new Error("Cargo did not report exactly one botlake_node dynamic library");
      addon = libraries[0];
    }
  }
  return { bl, addon };
}

async function run(argv: string[], cwd: string, env = process.env): Promise<string> {
  const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "inherit" });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`${argv.join(" ")} failed in ${cwd} (exit ${code})`);
  return stdout;
}

if (import.meta.main) {
  const [destination = join(root, "out"), profile = "release", addonSnapshot] = Bun.argv.slice(2);
  if (profile !== "dev" && profile !== "release")
    throw new Error("Expected dev or release profile");
  await buildCli(destination, profile, addonSnapshot);
}

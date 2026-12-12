/**
 * Smoke test of installed `botlake` and `bl` executables, run as a service would run them.
 *
 *   bun scripts/installed-cli-smoke.ts /absolute/installed/bin
 *
 * The fixture home helper uses only built-ins; no workspace install is needed.
 * Needs Bun, registry access for `botlake init` and a non-root user. Uses its own HOME, BL_HOME and
 * TMPDIR under one temporary directory, and signals only the processes it spawned.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { assertFixtureHome, fixtureEnv } from "../cli/botlake/test/fixtures/home.ts";

const [installed] = process.argv.slice(2);
assert.ok(
  installed !== undefined && isAbsolute(installed),
  "usage: bun scripts/installed-cli-smoke.ts /absolute/installed/bin",
);
assert.notEqual(process.getuid?.(), 0, "run as non-root: root can write a read-only TMPDIR");
const darwin = process.platform === "darwin";
const root = await realpath(await mkdtemp(join(tmpdir(), "bls-")));
const prefix = join(root, "prefix/bin");
const botlake = join(prefix, "botlake");
const bl = join(prefix, "bl");
const env = fixtureEnv(join(root, "h"), {
  HOME: join(root, "home"),
  // Homebrew's service PATH, with a private prefix holding only what the formula installs.
  PATH: `${prefix}:${join(root, "prefix/sbin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
  TMPDIR: join(root, "tmp"),
});

const live = new Set<Bun.Subprocess>();
let interrupted = false as boolean;
// Pending steps then fail, and the `finally` below cleans up.
function interrupt(): void {
  interrupted = true;
  for (const child of live) child.kill("SIGTERM");
}
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

function track<T extends Bun.Subprocess>(spawn: () => T): T {
  assert.ok(!interrupted, "interrupted");
  const child = spawn();
  live.add(child);
  void child.exited.then(() => live.delete(child));
  return child;
}

/** Wait for a child, killing it if it outlasts the bound. */
async function bounded(child: Bun.Subprocess, ms: number): Promise<number> {
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, ms);
  const code = await child.exited;
  clearTimeout(timer);
  return code;
}

async function ok(argv: string[], cwd = "/", childEnv = env): Promise<string> {
  const child = track(() =>
    Bun.spawn(argv, { cwd, env: childEnv, stdout: "pipe", stderr: "pipe" }),
  );
  const [code, stdout, stderr] = await Promise.all([
    bounded(child, 300_000),
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(code, 0, `${argv.join(" ")} exited ${code}:\n${stderr}${stdout}`);
  return stdout;
}

async function json(argv: string[], cwd?: string): Promise<unknown> {
  return JSON.parse(await ok(argv, cwd));
}

/** `botlake start`, up to its ready line or its exit. */
async function serve(name: string, cwd: string, serviceEnv = env) {
  const log = join(root, `${name}.log`);
  const child = track(() =>
    Bun.spawn([botlake, "start"], {
      cwd,
      env: serviceEnv,
      stdout: "pipe",
      stderr: Bun.file(log),
    }),
  );
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, 30_000);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let line = "";
  while (!line.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    line += decoder.decode(value, { stream: true });
  }
  clearTimeout(timer);
  const stop = async () => {
    assertFixtureHome(
      JSON.parse(await ok([botlake, "status"], "/", serviceEnv)),
      serviceEnv.BL_HOME,
      child.pid,
    );
    await ok([botlake, "stop"], "/", serviceEnv);
    assert.equal(await bounded(child, 30_000), 0, readFileSync(log, "utf8"));
  };
  return { ready: line === '{"ready":true}\n', child, log, stop };
}

async function lifecycle(): Promise<void> {
  const supervisor = await serve("supervisor", "/");
  assert.ok(supervisor.ready, "supervisor did not become ready");
  assert.partialDeepStrictEqual(await json([botlake, "inspect"]), { runtime: "bun" });

  const workspace = join(root, "ws");
  await mkdir(workspace);
  const init = [botlake, "init", "--workspace", workspace, "--name", "smoke"];
  assert.partialDeepStrictEqual(await json(init), { created: true, name: "smoke" });
  await ok([botlake, "lake", "start", "--workspace", workspace]);
  const node = (input: object) =>
    json([bl, "--workspace", "smoke", "--input", JSON.stringify(input), "node"]);
  await node({ command: "add", title: "installed smoke" });
  const nodes = await node({ command: "list" });
  assert.partialDeepStrictEqual(nodes, { total: 1 });
  const code = 'return await api.call("node", {command: "list"});';
  assert.deepEqual(await json([botlake, "lake", "eval", "--workspace", "smoke", code]), nodes);
  assertFixtureHome(await json([botlake, "status"]), env.BL_HOME, supervisor.child.pid);
  await ok([botlake, "lake", "restart", "--workspace", "smoke"]);
  assert.deepEqual(await node({ command: "list" }), nodes);
  await supervisor.stop();
}

/** `.env` and `bunfig.toml` in the working directory must not reach the compiled executable. */
async function poisonedCwd(version: unknown): Promise<void> {
  const cwd = join(root, "dotted");
  const marker = join(cwd, "preload-ran");
  await mkdir(cwd);
  // A supervisor that read this .env would refuse to start (first) or warn (second).
  await writeFile(join(cwd, ".env"), "BUN_FEATURE_FLAG_NO_ORPHANS=1\nBL_AUDIENCE=dotenv-leak\n");
  await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await writeFile(
    join(cwd, "preload.ts"),
    'require("node:fs").writeFileSync(`${import.meta.dir}/preload-ran`, "");\n',
  );
  // Positive control: plain Bun in this directory does read both files.
  await writeFile(join(cwd, "control.ts"), "console.log(process.env.BL_AUDIENCE);\n");
  assert.equal(await ok([join(prefix, "bun"), "control.ts"], cwd), "dotenv-leak\n");
  assert.ok(await Bun.file(marker).exists(), "the bunfig.toml trap is not live");
  await rm(marker);

  const supervisor = await serve("dotted", cwd);
  assert.ok(supervisor.ready, readFileSync(supervisor.log, "utf8"));
  assert.deepEqual(await json([botlake, "--version"], cwd), version);
  assert.partialDeepStrictEqual(await json([botlake, "status"], cwd), { members: [] });
  await supervisor.stop();
  assert.ok(!readFileSync(supervisor.log, "utf8").includes("BL_AUDIENCE"), ".env was loaded");
  assert.ok(!(await Bun.file(marker).exists()), "bunfig.toml preload ran");
}

/** The supervisor extracts its embedded addon into TMPDIR. */
async function readOnlyTmpdir(): Promise<string> {
  const readOnly = join(root, "read-only");
  await mkdir(readOnly, { mode: 0o500 });
  const restricted = fixtureEnv(join(root, "r"), { ...env, TMPDIR: readOnly });
  const supervisor = await serve("read-only", "/", restricted);
  if (supervisor.ready) {
    await supervisor.stop();
    assert.fail("expected addon extraction to fail");
  }
  assert.notEqual(await bounded(supervisor.child, 10_000), 0);
  const stderr = readFileSync(supervisor.log, "utf8");
  for (const part of ["cannot load botlake-native.node", "writable", readOnly])
    assert.ok(stderr.includes(part), `addon failure does not mention ${part}:\n${stderr}`);
  return "failed with the actionable message";
}

try {
  for (const dir of [prefix, env.HOME, env.TMPDIR, join(root, "opt")])
    await mkdir(dir, { recursive: true });
  // Copy away from the source directory, then link into the prefix as a formula install does.
  for (const name of ["botlake", "bl"]) {
    const copy = join(root, "opt", name);
    await copyFile(join(installed, name), copy);
    await chmod(copy, 0o755);
    await symlink(copy, join(prefix, name));
    if (darwin) await ok(["/usr/bin/codesign", "--verify", "--strict", copy]);
  }
  await symlink(process.execPath, join(prefix, "bun"));

  const version = await json([botlake, "--version"]);
  assert.deepEqual(await json([bl, "--version"]), version, "botlake and bl versions differ");
  assert.partialDeepStrictEqual(version, { protocol_version: 1 });
  await lifecycle();
  await poisonedCwd(version);
  const result = {
    ok: true,
    platform: `${process.platform}-${process.arch}`,
    bun: Bun.version,
    version,
    codesign: darwin ? "verified" : "not applicable",
    readOnlyTmpdir: await readOnlyTmpdir(),
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  for (const file of readdirSync(root).filter((name) => name.endsWith(".log")))
    process.stderr.write(`${file}:\n${readFileSync(join(root, file), "utf8")}`);
  throw error;
} finally {
  // A first TERM shuts a supervisor down in order; a second, after `interrupt`, would cut it short.
  for (const child of live) {
    if (!interrupted) child.kill("SIGTERM");
    await bounded(child, 20_000);
  }
  await rm(root, { recursive: true, force: true });
}

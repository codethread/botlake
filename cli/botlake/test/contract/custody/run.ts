// From the repo root (also runnable in a non-root Linux arm64 --init container):
// TMPDIR=/tmp/claude qlock exec --lock /tmp/agent-cpu.lock -w 900 -- bun cli/botlake/test/contract/custody/run.ts
// Requires pinned Bun and Rust, cc and mkfifo; allow at least 512 PIDs and 1024 fds.
import assert from "node:assert/strict";
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildRust, compileNativeBun } from "../../../../../scripts/build-cli.ts";
import { gatePath, outputRoot, until } from "./support.ts";

assert.ok(
  process.platform === "darwin" || process.platform === "linux",
  "requires Darwin or Linux",
);
const root = resolve(import.meta.dirname, "../../../../..");
const pinned = /^bun = "([^"]+)"/mu.exec(readFileSync(join(root, "mise.toml"), "utf8"))?.[1];
assert.equal(Bun.version, pinned, "run with the repository's pinned Bun");
process.env["TMPDIR"] = "/tmp/claude";
await mkdir("/tmp/claude", { recursive: true });
const scratch = await realpath(await mkdtemp("/tmp/claude/custody-contract-"));
try {
  const fixture = join(scratch, "custody-child");
  checked([
    "cc",
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    join(import.meta.dirname, "child.c"),
    "-o",
    fixture,
  ]);
  const { addon } = await buildRust([
    "--release",
    "--target-dir",
    join(scratch, "target"),
    "--features",
    "botlake-node/panic-probe",
  ]);
  const binary = join(scratch, "custody-probe");
  const entry = join(import.meta.dirname, "probe.ts");
  // Bun starts the first entry; bundle the second so new Worker(URL) works
  // without accessing the checkout.
  await compileNativeBun([entry, join(import.meta.dirname, "worker.ts")], binary, addon);

  const stage = join(scratch, "source-addon");
  await mkdir(stage);
  await copyFile(addon, join(stage, "botlake-native.node"));
  await verify("source", [process.execPath, entry], fixture, { NODE_PATH: stage });
  // The compiled probe is run without a staged addon, NODE_PATH, or the checkout as its cwd.
  await rm(stage, { recursive: true });
  await verify("compiled", [binary], fixture, {});
} finally {
  await rm(scratch, { recursive: true, force: true });
}

function checked(argv: string[]): void {
  const result = Bun.spawnSync(argv, { stdout: "inherit", stderr: "inherit" });
  assert.equal(result.exitCode, 0, `${argv.join(" ")} failed`);
}

async function verify(
  mode: string,
  command: string[],
  fixture: string,
  extraEnv: Record<string, string>,
) {
  console.log(`${mode}: Bun ${Bun.version}, ${process.platform}-${process.arch}`);
  const home = join(scratch, `${mode}-home`);
  const tmp = join(home, "tmp");
  await mkdir(tmp, { recursive: true });
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    BL_HOME: join(home, ".botlake"),
    TMPDIR: tmp,
    CUSTODY_CONTRACT_OMITTED: "ambient; must not leak",
    // In particular, BUN_FEATURE_FLAG_NO_ORPHANS is not inherited.
    ...extraEnv,
  };
  await withGate(join(home, "suite"), async (dir) => {
    assert.equal(await run("suite", dir, 60_000), "custody suite passed");
  });
  await withGate(join(home, "leave-child"), async (dir, writer) => {
    console.log("  natural parent exit with a live custody child and no shutdown");
    const stdout = await run("leave-child", dir, 8000);
    assert.match(stdout, /\/stdout\.log$/u);
    assert.ok(stdout.startsWith(`${outputRoot(dir)}/`), "expected private custody log path");
    // The parent is already gone. A fresh reply proves its child stayed alive
    // and that the runner is releasing only the fixture started by this case.
    assert.equal(writeSync(writer, "!"), 1);
    await until("child reply after parent exit", () =>
      readFileSync(stdout, "utf8").endsWith("\nalive\n") ? true : undefined,
    );
  });

  async function run(scenario: string, dir: string, timeout: number): Promise<string> {
    const child = Bun.spawn([...command, scenario, dir, fixture], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      timeout,
      killSignal: "SIGKILL",
    });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    assert.equal(code, 0, `${mode}/${scenario}: exit ${code}, signal ${String(child.signalCode)}`);
    return out.trim();
  }
}

async function withGate(dir: string, use: (dir: string, writer: number) => Promise<void>) {
  mkdirSync(dir);
  const gate = gatePath(dir);
  checked(["mkfifo", "-m", "600", gate]);
  // Bootstrap the writer without relying on unspecified O_RDWR FIFO open
  // behaviour. After this, only the runner holds a writer. Its close releases
  // every fixture even when the suite crashed or the watchdog killed it.
  const reader = openSync(gate, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = (() => {
    try {
      return openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK);
    } finally {
      closeSync(reader);
    }
  })();
  try {
    await use(dir, writer);
  } finally {
    closeSync(writer);
  }
}

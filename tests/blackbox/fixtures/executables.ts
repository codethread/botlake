import { spawnSync } from "node:child_process";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCli } from "../../../scripts/build-cli.ts";

export interface Executables {
  botlake: string;
  bl: string;
}

/** The two CLIs under a build or install prefix. */
export function executables(bin: string): Executables {
  return { botlake: join(bin, "botlake"), bl: join(bin, "bl") };
}

const builds = join(tmpdir(), "botlake-cli-builds");

/**
 * Builds the CLIs once per test run, shared by its workers and the scripts its tests spawn. The
 * first process to claim the owner file builds; the others wait for its result.
 */
export async function builtCli(): Promise<string> {
  const prepared = process.env["BOTLAKE_TEST_BUILD_BIN"];
  if (prepared !== undefined) return prepared;
  const dir = join(builds, runKey(testRun()));
  const bin = join(dir, "bin");
  const result = join(dir, "result");
  await mkdir(dir, { recursive: true });
  // Publish both records whole: write a private file, then link or rename it into place.
  const claim = join(dir, `claim-${process.pid}`);
  await writeFile(claim, String(process.pid));
  const claimed = await link(claim, join(dir, "owner")).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
      throw error;
    },
  );
  await rm(claim);
  if (!claimed) return awaitBuild(dir, result, bin);
  let outcome = "ok";
  try {
    await pruneFinishedRuns();
    await buildCli(bin, "dev");
  } catch (error) {
    outcome = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw error;
  } finally {
    await writeFile(`${result}.tmp`, outcome);
    await rename(`${result}.tmp`, result);
  }
  return bin;
}

async function awaitBuild(dir: string, result: string, bin: string): Promise<string> {
  const owner = Number(await readFile(join(dir, "owner"), "utf8"));
  for (;;) {
    // Read liveness first so a result published just before the owner exits is still seen.
    const ownerAlive = alive(owner);
    const outcome = await readFile(result, "utf8").catch(() => null);
    if (outcome === "ok") return bin;
    if (outcome !== null) throw new Error(`CLI build failed in process ${owner}:\n${outcome}`);
    if (!ownerAlive) throw new Error(`CLI build owner ${owner} exited without a result`);
    await Bun.sleep(100);
  }
}

/**
 * The nearest `bun test` process at or above this one; a `--parallel` worker belongs to its
 * coordinator. Outside a test run, this process.
 */
function testRun(): number {
  for (let pid = process.pid; pid > 1;) {
    const [parent = "", ...command] = spawnSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
      encoding: "utf8",
    })
      .stdout.trim()
      .split(/\s+/u);
    const argv = command.join(" ");
    if (/(?:^|\/)bun test(?: |$)/u.test(argv))
      return argv.includes(" --test-worker") ? Number(parent) : pid;
    pid = Number(parent);
  }
  return process.pid;
}

/** PID plus start time, so a reused PID never adopts an older run's binaries. */
function runKey(pid: number): string {
  const key = liveKey(pid);
  if (key === undefined) throw new Error(`Cannot read the start time of process ${pid}`);
  return key;
}

function liveKey(pid: number): string | undefined {
  const started = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const time = Date.parse(started.stdout.trim());
  return started.status === 0 && !Number.isNaN(time) ? `${pid}-${time}` : undefined;
}

async function pruneFinishedRuns(): Promise<void> {
  for (const entry of await readdir(builds))
    if (liveKey(Number(entry.split("-")[0])) !== entry)
      await rm(join(builds, entry), { recursive: true, force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

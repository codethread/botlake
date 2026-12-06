import { spawnSync } from "node:child_process";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCli } from "../../../scripts/build-cli.ts";

type Implementation = "go" | "bun";

export interface Executables {
  /** Runs `start`; chosen by BOTLAKE_SUPERVISOR. */
  supervisor: string;
  /** Runs every other `botlake` command; chosen by BOTLAKE_ADMIN. */
  admin: string;
  bl: string;
}

/** The CLIs this test run built, with the supervisor and admin implementations selected independently. */
export async function executables(): Promise<Executables> {
  const supervisor = implementation("BOTLAKE_SUPERVISOR");
  const admin = implementation("BOTLAKE_ADMIN");
  const bin = await builtCli();
  const path = (selected: Implementation) =>
    join(bin, selected === "go" ? "botlake" : "botlake-bun");
  return { supervisor: path(supervisor), admin: path(admin), bl: join(bin, "bl") };
}

function implementation(variable: "BOTLAKE_SUPERVISOR" | "BOTLAKE_ADMIN"): Implementation {
  const value = process.env[variable] ?? "go";
  if (value === "go" || value === "bun") return value;
  throw new Error(`${variable} must be go or bun, not ${JSON.stringify(value)}`);
}

const builds = join(tmpdir(), "botlake-cli-builds");

/**
 * Builds the CLIs once per test run. `bun test --parallel` runs files in worker processes of one
 * coordinator, so the run is the coordinator; otherwise it is this process. The first process to
 * create the owner file builds; the others wait for its result.
 */
export async function builtCli(): Promise<string> {
  const run = process.env["BUN_TEST_WORKER_ID"] === undefined ? process.pid : process.ppid;
  const dir = join(builds, runKey(run));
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

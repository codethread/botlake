// Every subprocess of a plugin-startup run is spawned here, so a signal can take down the one in
// flight (and whatever it started) and wait for it before anything it uses is deleted, and so a
// hung child fails its sample instead of stalling the run.
//
// Each child leads a process group of its own, so killing the group also reaches a grandchild
// that has outlived its parent and been reparented, which a walk of the parent chain cannot find.

/** The run, not the plugin, is at fault: a measurement that cannot be trusted. */
export class Invalid extends Error {}

const live = new Set<Bun.Subprocess>();

function table(): Map<number, number[]> {
  const rows = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString();
  const childrenOf = new Map<number, number[]>();
  for (const line of rows.trim().split("\n")) {
    const [pid = 0, ppid = 0] = line.trim().split(/\s+/u).map(Number);
    childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid]);
  }
  return childrenOf;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Kill every descendant of a process, deepest first, leaving the process itself. */
export function killDescendants(pid: number): void {
  const childrenOf = table();
  const doomed = [pid];
  for (const parent of doomed) doomed.push(...(childrenOf.get(parent) ?? []));
  for (const victim of doomed.slice(1).toReversed()) kill(victim);
}

/** A child's whole group, and whatever it still has in its parent chain. */
function killChild(child: Bun.Subprocess): void {
  kill(-child.pid);
  killDescendants(child.pid);
  kill(child.pid);
}

export interface Spawned {
  stdout: string;
  stderr: string;
  /** Spawn to exit, with output read. */
  ms: number;
}

/** Run a command to completion. A nonzero exit, or one past the watchdog, is `Invalid`. */
export async function spawn(
  argv: string[],
  options: { cwd: string; env: Record<string, string>; stdin?: string; watchdogMs: number },
): Promise<Spawned> {
  const started = performance.now();
  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  live.add(child);
  const expired = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    killChild(child);
    expired.resolve(null);
  }, options.watchdogMs);
  try {
    // Output ends when every holder of the pipe has gone, which the watchdog cannot assume.
    const outcome = await Promise.race([
      Promise.all([child.stdout.text(), child.stderr.text(), child.exited]),
      expired.promise,
    ]);
    if (outcome === null)
      throw new Invalid(`${argv.join(" ")} was killed after ${options.watchdogMs / 1000} s`);
    const [stdout, stderr, code] = outcome;
    const ms = performance.now() - started;
    if (code !== 0)
      throw new Invalid(`${argv.join(" ")} exited ${code}:\n${stderr.trim().slice(-800)}`);
    return { stdout: stdout.trim(), stderr: stderr.trim(), ms };
  } finally {
    clearTimeout(timer);
    live.delete(child);
  }
}

/** Kill everything in flight and wait until it has exited. */
export async function stopAll(): Promise<void> {
  const running = [...live];
  for (const child of running) killChild(child);
  await Promise.all(running.map((child) => child.exited));
}

/** Kill every process whose command line names `dir`: a daemon a signal caught mid-setup. */
export function killUnder(dir: string): void {
  const rows = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString();
  for (const line of rows.trim().split("\n")) {
    const [pid = "", ...command] = line.trim().split(/\s+/u);
    if (Number(pid) !== process.pid && command.join(" ").includes(dir)) kill(Number(pid));
  }
}

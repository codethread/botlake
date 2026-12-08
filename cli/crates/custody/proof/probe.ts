// Proof that native custody children stay waitable, with exact exit facts, while Bun.spawn,
// node:child_process and Worker churn run around them. The same workload runs interpreted and
// compiled: `bun probe.ts <interpreted|compiled>`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { churn } from "./churn.ts";
import { loadProbe, type ProbeExit } from "./native.ts";

const SPAWNS = 48;
const ROUNDS = 24;
const WORKERS_PER_ROUND = 2;
const WIDTH = 4;

const mode = process.argv[2];
assert.ok(mode === "interpreted" || mode === "compiled", "mode must be interpreted or compiled");
const probe = loadProbe();
setTimeout(() => {
  console.error("custody proof exceeded its 150s watchdog");
  process.exit(2);
}, 150_000).unref();

// Workers churn children on other threads; only this thread touches custody. The blob carries
// churn's own source, so both modes run one workload with no extra bundled entrypoint.
const workerUrl = URL.createObjectURL(
  new Blob(
    [
      `const churn = ${churn.toString()};\nself.onmessage = async (e) => self.postMessage(await churn(e.data));`,
    ],
    { type: "text/javascript" },
  ),
);

interface Plan {
  readonly argv: string[];
  /** Custody's exact wire facts: a signalled child is code -1 with its stable wire signal value. */
  readonly exit: { code: number; signal: string | null };
}

function plan(i: number): Plan {
  const code = (i % 97) + 1;
  switch (i % 4) {
    case 0:
      return { argv: ["/bin/sh", "-c", `exit ${code}`], exit: { code, signal: null } };
    case 1:
      // Exit during churn rather than before it starts.
      return { argv: ["/bin/sh", "-c", `sleep 0.25; exit ${code}`], exit: { code, signal: null } };
    case 2:
      return { argv: ["/bin/sh", "-c", "kill -KILL $$"], exit: { code: -1, signal: "killed" } };
    default:
      return { argv: ["/bin/sh", "-c", "kill -TERM $$"], exit: { code: -1, signal: "terminated" } };
  }
}

const plans = new Map<number, Plan>();
for (let i = 0; i < SPAWNS; i++) {
  const child = plan(i);
  plans.set(probe.custodySpawn(child.argv, "/"), child);
}
assert.equal(plans.size, SPAWNS, "native pids must be unique while all are unreaped");

// Reap in an order unrelated to spawn order, so no FIFO wait strategy can pass by luck.
const order = [...plans.keys()].toSorted(
  (a, b) => ((a * 2654435761) % 1013) - ((b * 2654435761) % 1013),
);
const reaped = new Map<number, ProbeExit>();
let churned = 0;
let abandoned = 0;

function record(pid: number, exit: ProbeExit): void {
  assert.ok(!reaped.has(pid), `pid ${pid} reaped twice`);
  const want = plans.get(pid);
  assert.ok(want !== undefined, `pid ${pid} was never spawned natively`);
  // napi-rs maps Option::None to undefined.
  assert.deepEqual({ code: exit.code, signal: exit.signal ?? null }, want.exit, `pid ${pid}`);
  reaped.set(pid, exit);
}

/** Waits (bounded) for the exit notice, requires a waitable zombie, then reaps. */
async function reapNotified(pid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!probe.custodyNotice(pid)) {
    assert.ok(Date.now() < deadline, `pid ${pid}: no exit notice within 10s`);
    await Bun.sleep(5);
  }
  assert.ok(probe.custodyExited(pid), `pid ${pid} was notified but is not a waitable zombie`);
  record(pid, probe.custodyReap(pid));
}

async function workerChurn(): Promise<number> {
  const worker = new Worker(workerUrl);
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  worker.addEventListener(
    "message",
    (e: MessageEvent<number>) => {
      resolve(e.data);
    },
    { once: true },
  );
  worker.addEventListener(
    "error",
    (e) => {
      reject(new Error(`worker failed: ${e.message}`));
    },
    {
      once: true,
    },
  );
  worker.postMessage(WIDTH);
  const count = await promise;
  worker.terminate();
  return count;
}

for (let round = 0; round < ROUNDS; round++) {
  const inFlight = [churn(WIDTH), ...Array.from({ length: WORKERS_PER_ROUND }, workerChurn)];
  if (round % 4 === 1) {
    // A worker torn down mid-startup must not disturb anyone else's exit status.
    const doomed = new Worker(workerUrl);
    doomed.postMessage(WIDTH);
    doomed.terminate();
    abandoned++;
  }
  assert.equal(
    spawnSync("/bin/sh", ["-c", "exit 9"], { stdio: "ignore" }).status,
    9,
    "spawnSync lost its exit status",
  );
  // Reap two children while the churn above is still in flight.
  for (const pid of order.splice(0, 2)) await reapNotified(pid);
  for (const count of await Promise.all(inFlight)) churned += count;
}

// Drain the rest with churn still around the last reaps.
const tail = churn(WIDTH);
for (const pid of order.splice(0)) await reapNotified(pid);
churned += await tail;

assert.equal(reaped.size, SPAWNS, "every native child must be reaped exactly once");
// The runtime's own wait machinery still works after custody reaped everything.
churned += await churn(WIDTH);

console.log(
  JSON.stringify({
    mode,
    bun: Bun.version,
    revision: Bun.revision,
    platform: `${process.platform}-${process.arch}`,
    spawns: SPAWNS,
    reaped: reaped.size,
    runtimeChildrenChecked: churned,
    syncChildrenChecked: ROUNDS,
    abandonedWorkers: abandoned,
    exact: {
      exited: [...plans.values()].filter((p) => p.exit.signal === null).length,
      signalled: [...plans.values()].filter((p) => p.exit.signal !== null).length,
    },
  }),
);
process.exit(0);

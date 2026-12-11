/**
 * The 20 ms unit budget, loaded with `bun test --preload` by `mise run test:unit` and nowhere else.
 *
 * Bun's `--timeout` only fails a test when its timer gets a turn, so a test that yields to the
 * event loop and then keeps computing finishes late and still passes, and a timeout argument on
 * the test overrides the flag. The hooks measure CPU time and enforce a generous elapsed ceiling for waits.
 *
 * These root hooks run first before and last after a test's own each-hooks, so the budget covers
 * the body and every `beforeEach`/`afterEach` around it. Import time and `beforeAll` are not
 * timed: do not park slow work there.
 */
import { afterEach, beforeEach, jest } from "bun:test";

import { warmSupervisorHarness } from "../cli/botlake/test/supervisor-harness.ts";

// Supervisor tests share the Effect runtime and in-memory lake lifecycle, so their first user
// would otherwise pay that cold cost. Warm-ups exclude all first-use cost on the exercised path,
// including genuine process-once work. Recurring test work still counts; unlisted cold paths can
// still push their first user over budget. Add an entry here with its shared cost and use only
// disposable fixture state. Never import or run test files here.
const harnessWarmups = [warmSupervisorHarness];
for (const warmup of harnessWarmups) await warmup();

const budgetMs = 20;
const elapsedCeilingMs = 200;
// Bind now so replacing the JavaScript function cannot change the elapsed-time sample.
const now = performance.now.bind(performance);

let startedAt: number | undefined;
let startedCpu: NodeJS.CpuUsage | undefined;
// Set when beforeEach refused to start a sample, so afterEach does not add a second, misleading error.
let refused = false;

beforeEach(() => {
  // Before sampling: under fake timers the clock is not wall time, so no sample would mean anything.
  if (jest.isFakeTimers()) {
    refused = true;
    jest.useRealTimers();
    throw new Error(
      "unit budget: Bun's fake timers were already on when the test started, for example from a beforeAll. Install them inside the test and call jest.useRealTimers() there; use Effect's TestClock for virtual time.",
    );
  }
  if (startedAt !== undefined) {
    refused = true;
    startedAt = undefined;
    throw new Error(
      "unit budget: a test started before the previous one finished. Unit tests cannot run concurrently; remove test.concurrent or --concurrent.",
    );
  }
  startedAt = now();
  startedCpu = process.threadCpuUsage();
});

afterEach(() => {
  const started = startedAt;
  const cpuStart = startedCpu;
  startedAt = undefined;
  startedCpu = undefined;
  if (refused) {
    refused = false;
    return;
  }
  if (started === undefined || cpuStart === undefined) {
    throw new Error(
      "unit budget: no start time was recorded for this test. Run it with `mise run test:unit`, which loads scripts/unit-budget.ts, and do not start tests concurrently.",
    );
  }
  const elapsed = now() - started;
  const usage = process.threadCpuUsage(cpuStart);
  const cpuMs = (usage.user + usage.system) / 1_000;
  // Restore real timers so the next test does not start under a fake clock.
  if (jest.isFakeTimers()) {
    jest.useRealTimers();
    throw new Error(
      "unit budget: the test left Bun's fake timers on. Call jest.useRealTimers() in the test; use Effect's TestClock for virtual time.",
    );
  }
  if (cpuMs > budgetMs) {
    throw new Error(
      `unit budget: the test used ${cpuMs.toFixed(1)} ms CPU; the budget is ${budgetMs} ms. Make it deterministic and in-memory, split it, or move integration work to a blackbox or supervisor contract test.`,
    );
  }
  if (elapsed > elapsedCeilingMs) {
    throw new Error(
      `unit budget: the test took ${elapsed.toFixed(1)} ms elapsed; the ceiling is ${elapsedCeilingMs} ms. Remove real waits or move the test to a blackbox or supervisor contract suite.`,
    );
  }
});

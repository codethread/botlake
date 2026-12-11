import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";

import { runEvaluator } from "../src/application/evaluation.ts";
import type { JobSpec } from "../src/ports/jobs.ts";
import { fakeJobs } from "./fakes/jobs.ts";

const spec: JobSpec = {
  argv: ["bun", "/ws/eval.ts"],
  env: { PATH: "/bin" },
  cwd: "/ws",
  stdin: new TextEncoder().encode("{}"),
  timeoutMs: 60_000,
  fds: [{ source: 2, target: 1 }],
};

const later = () => performance.now() + 60_000;
async function until(condition: () => boolean) {
  const ceiling = performance.now() + 200;
  while (!condition()) {
    if (performance.now() > ceiling) throw new Error("condition not reached");
    await Effect.runPromise(Effect.yieldNow);
  }
}

/** Starts a run and returns once the evaluator job has been admitted. */
async function start(deadlineAt: number, interrupted = Promise.withResolvers<number>().promise) {
  const jobs = fakeJobs({ holdCancel: true });
  const ending = Effect.runPromise(
    runEvaluator(spec, deadlineAt, interrupted).pipe(Effect.provide(jobs.layer)),
  );
  await until(() => jobs.jobs.length > 0);
  return { job: jobs.jobs[0], ending };
}

test("a natural exit before the deadline is reported as the job's own exit", async () => {
  const { job, ending } = await start(later());
  job?.exit({ code: 3 });
  expect(await ending).toEqual({ kind: "exit", exit: { code: 3, killed: false } });
});

test("a job the native deadline killed is a deadline, whatever its status", async () => {
  const { job, ending } = await start(later());
  job?.exit({ code: -1, signal: "killed", killed: true });
  expect(await ending).toEqual({ kind: "deadline" });
});

test("an exit after the deadline instant without a kill is the job's own exit", async () => {
  const { job, ending } = await start(performance.now() - 1);
  job?.exit({ code: 0 });
  expect(await ending).toEqual({ kind: "exit", exit: { code: 0, killed: false } });
});

test("a start failure is kept for the caller", async () => {
  const { job, ending } = await start(later());
  job?.fail('exec: "bun": executable file not found in $PATH');
  const ended = await ending;
  expect(ended.kind).toBe("failed");
  expect(ended.kind === "failed" && ended.error.message).toContain("executable file not found");
});

test("an interrupt kills the job and ends only once its leader is reaped", async () => {
  const interrupt = Promise.withResolvers<number>();
  const { job, ending } = await start(later(), interrupt.promise);
  let ended = false;
  void ending.then(() => {
    ended = true;
  });
  interrupt.resolve(performance.now());
  await until(() => job?.cancelled === true);
  expect(job?.cancelled).toBe(true);
  expect(ended).toBe(false);
  job?.finishCancel();
  expect(await ending).toEqual({ kind: "interrupt" });
});

test("an interrupt that arrives after the deadline still reports the deadline", async () => {
  const deadlineAt = later();
  const interrupt = Promise.withResolvers<number>();
  const { job, ending } = await start(deadlineAt, interrupt.promise);
  interrupt.resolve(deadlineAt + 1);
  await until(() => job?.cancelled === true);
  job?.finishCancel();
  expect(await ending).toEqual({ kind: "deadline" });
});

test("a failed wait for an interrupted job's leader is reported, not taken as a clean stop", async () => {
  const interrupt = Promise.withResolvers<number>();
  const { job, ending } = await start(later(), interrupt.promise);
  interrupt.resolve(performance.now());
  await until(() => job?.cancelled === true);
  expect(job?.cancelled).toBe(true);
  job?.failWait("owned job reap failed");
  const ended = await ending;
  expect(ended.kind === "stop-failed" && [ended.reason, ended.error.message]).toEqual([
    "interrupt",
    "owned job reap failed",
  ]);
});

test("a failed stop after the deadline reports the deadline as its reason", async () => {
  const deadlineAt = later();
  const interrupt = Promise.withResolvers<number>();
  const { job, ending } = await start(deadlineAt, interrupt.promise);
  interrupt.resolve(deadlineAt);
  await until(() => job?.cancelled === true);
  job?.failWait("owned job reap failed");
  const ended = await ending;
  expect(ended.kind === "stop-failed" && ended.reason).toBe("deadline");
});

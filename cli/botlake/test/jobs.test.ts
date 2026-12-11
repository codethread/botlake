import { afterEach, beforeEach, expect, test } from "bun:test";
import assert from "node:assert/strict";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { nativeJobs } from "../src/adapters/jobs.ts";
import { Jobs, type JobSpec } from "../src/ports/jobs.ts";
import { UncertainJobExit } from "../src/ports/uncertain-job-exit.ts";
import { TestFailure } from "./fakes/failure.ts";
import { fakeJobs, type FakeJobs } from "./fakes/jobs.ts";

const spec: JobSpec = {
  argv: ["sh", "-c", "cat"],
  env: { PATH: "/bin" },
  cwd: "/ws",
  stdin: new TextEncoder().encode("input"),
  timeoutMs: 1_000,
  fds: [{ source: 9, target: 3 }],
};

const unhandled: unknown[] = [];
const record = (reason: unknown) => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", record);
});
afterEach(() => {
  process.off("unhandledRejection", record);
});

async function flush() {
  for (let i = 0; i < 10; i++) await Effect.runPromise(Effect.yieldNow);
}
const service = (fake: FakeJobs) => Effect.runSync(Effect.provide(Jobs, fake.layer));

test("a job that exits reports its status and is not cancelled afterwards", async () => {
  const jobs = fakeJobs();
  const port = service(jobs);
  const run = Effect.runPromise(port.run(spec));
  const job = jobs.jobs[0];
  expect(job?.spec).toEqual(spec);
  expect(job?.running).toBe(true);
  job?.exit({ code: 3, signal: "terminated" });
  expect(await run).toEqual({ code: 3, signal: "terminated", killed: false });
  expect(job?.cancelled).toBe(false);
});

test("interruption kills the job and completes only once its leader is reaped", async () => {
  const jobs = fakeJobs({ holdCancel: true });
  const port = service(jobs);
  const fiber = Effect.runFork(port.run(spec));
  const job = jobs.jobs[0];
  expect(job?.running).toBe(true);

  let interrupted = false;
  const done = Effect.runPromise(Fiber.interrupt(fiber)).then(() => {
    interrupted = true;
  });
  await flush();
  expect(job?.cancelled).toBe(true);
  expect(interrupted).toBe(false);

  job?.finishCancel();
  await done;
  expect(job?.running).toBe(false);
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(Exit.hasFails(exit)).toBe(false);
});

test("a failure to stop an interrupted job joins the interruption instead of vanishing", async () => {
  const jobs = fakeJobs({ holdCancel: true });
  const port = service(jobs);
  const observed: UncertainJobExit[] = [];
  const fiber = Effect.runFork(
    port.run(spec, (error) => {
      observed.push(error);
    }),
  );
  const done = Effect.runPromise(Fiber.interrupt(fiber));
  jobs.jobs[0]?.failWait("could not signal group");
  await done;
  await flush();
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(Exit.hasFails(exit)).toBe(true);
  expect(String(exit)).toContain("could not signal group");
  expect(observed).toHaveLength(1);
  expect(observed[0]).toBeInstanceOf(UncertainJobExit);
  expect(observed[0]?.message).toBe("could not signal group");
  expect(unhandled).toEqual([]);
});

test("an unconfirmed exit is typed and observed once", async () => {
  const jobs = fakeJobs();
  const port = service(jobs);
  const observed: UncertainJobExit[] = [];
  const run = Effect.runPromise(
    Effect.flip(
      port.run(spec, (error) => {
        observed.push(error);
      }),
    ),
  );
  jobs.jobs[0]?.failWait("wait failed");
  const result = await run;
  assert.ok(result instanceof UncertainJobExit);
  expect(observed).toEqual([result]);
});

test("the adapter preserves spawn and validation errors", async () => {
  const jobs = fakeJobs();
  const port = service(jobs);
  const run = Effect.runPromise(
    Effect.flip(
      port.run(spec, () => {
        throw new TestFailure("unexpected observer call");
      }),
    ),
  );
  jobs.jobs[0]?.fail("spawn sh: no such file");
  const failure = await run;
  expect(failure.message).toBe("spawn sh: no such file");
  expect(failure).not.toBeInstanceOf(UncertainJobExit);

  const throwing = nativeJobs(() => ({
    newJobCancel: () => ({ started: false, cancel() {} }),
    runOwnedJob() {
      throw new Error("invalid job spec");
    },
  }));
  expect((await Effect.runPromise(Effect.flip(throwing.run(spec)))).message).toBe(
    "invalid job spec",
  );
});

test("interruption before the job starts never starts it", async () => {
  const jobs = fakeJobs();
  const port = service(jobs);
  const fiber = Effect.runFork(Effect.yieldNow.pipe(Effect.andThen(port.run(spec))));
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(jobs.jobs).toHaveLength(0);
});

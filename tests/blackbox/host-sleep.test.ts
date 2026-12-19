import { expect, test } from "bun:test";

import {
  awake,
  ManualClock,
  SleptThrough,
  SuspensionUnsupported,
  systemClock,
  type Clock,
} from "@botlake/core";
import { awake as awakePromise } from "@botlake/core/promise";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const offline = new Error("ssh: connect to host github.com: Operation timed out");

test("a failure across host sleep becomes SleptThrough with the duration and its cause", async () => {
  const clock = new ManualClock(0);
  const failure = await awakePromise(clock, async () => {
    clock.suspend(654_000);
    throw offline;
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(SleptThrough);
  expect(failure).toMatchObject({ _tag: "SleptThrough", sleptMs: 654_000, cause: offline });
  expect(String(failure)).toContain("Host slept for at least 654s while this ran: ssh: connect");
});

test("a failure without sleep, and any success, pass through unchanged", async () => {
  const clock = new ManualClock(0);
  // Earlier sleep is not sleep during the work.
  clock.suspend(60_000);

  expect(
    await awakePromise(clock, async () => {
      throw offline;
    }).catch((error: unknown) => error),
  ).toBe(offline);
  expect(
    await awakePromise(clock, async () => {
      clock.suspend(1_000);
      return "current";
    }),
  ).toBe("current");
});

test("the Effect form classifies typed failures and leaves defects alone", async () => {
  const clock = new ManualClock(0);
  const slept = await Effect.runPromiseExit(
    awake(
      clock,
      Effect.suspend(() => {
        clock.suspend(5);
        return Effect.fail("dropped" as const);
      }),
    ),
  );
  expect(slept).toStrictEqual(Exit.fail(new SleptThrough(5, "dropped")));

  const defect = await Effect.runPromiseExit(
    awake(
      clock,
      Effect.suspend(() => {
        clock.suspend(5);
        return Effect.die("bug");
      }),
    ),
  );
  expect(defect).toStrictEqual(Exit.die("bug"));
});

test("classification keeps every reason of a composite cause", async () => {
  const clock = new ManualClock(0);
  const both = Effect.failCause(Cause.combine(Cause.fail("a"), Cause.fail("b")));
  expect(await Effect.runPromiseExit(awake(clock, both))).toStrictEqual(
    Exit.failCause(Cause.combine(Cause.fail("a"), Cause.fail("b"))),
  );

  const slept = await Effect.runPromiseExit(
    awake(
      clock,
      Effect.suspend(() => {
        clock.suspend(5);
        return Effect.failCause(Cause.combine(Cause.fail("a"), Cause.interrupt()));
      }),
    ),
  );
  expect(Exit.isFailure(slept) && Cause.hasInterrupts(slept.cause)).toBe(true);
  expect(Exit.isFailure(slept) && Cause.squash(slept.cause)).toStrictEqual(
    new SleptThrough(5, "a"),
  );
});

test("the Promise form rejects with the caller's own value, whatever it is", async () => {
  const clock = new ManualClock(0);
  const own = new Cause.UnknownError(new Error("inner"));
  expect(
    await awakePromise(clock, async () => {
      throw own;
    }).catch((error: unknown) => error),
  ).toBe(own);

  const unprintable: unknown = Object.create(null);
  const failure = await awakePromise(clock, async () => {
    clock.suspend(2_000);
    throw unprintable;
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({ _tag: "SleptThrough", sleptMs: 2_000 });
  expect(failure instanceof SleptThrough && failure.cause).toBe(unprintable);

  const hostile = new Error("hidden");
  Object.defineProperty(hostile, "message", {
    get: () => {
      throw new Error("getter");
    },
  });
  const classified = await awakePromise(clock, async () => {
    clock.suspend(1_000);
    throw hostile;
  }).catch((error: unknown) => error);
  expect(classified instanceof SleptThrough && classified.cause).toBe(hostile);

  const symbolic = Object.assign(new Error(), { message: Symbol("odd") });
  const coerced = await awakePromise(clock, async () => {
    clock.suspend(1_000);
    throw symbolic;
  }).catch((error: unknown) => error);
  expect(coerced instanceof SleptThrough && coerced.cause).toBe(symbolic);
});

test("an unobservable clock refuses before running the work", async () => {
  const blind: Clock = { now: () => 0, arm: () => () => {} };
  let ran = false;
  const failure = await awakePromise(blind, async () => {
    ran = true;
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(SuspensionUnsupported);
  expect(ran).toBe(false);
});

test("suspend wakes due timers, as a real wake does", () => {
  const clock = new ManualClock(0);
  let fired = false;
  clock.arm(1_000, () => {
    fired = true;
  });
  clock.suspend(5_000);
  expect(fired).toBe(true);
  expect(clock.now()).toBe(5_000);
});

test.if(process.platform === "darwin")(
  "the system clock never proves sleep on an awake host",
  async () => {
    const failures = Array.from({ length: 2_000 }, () =>
      awakePromise(systemClock, async () => {
        throw offline;
      }).catch((error: unknown) => error),
    );
    for (const failure of await Promise.all(failures)) expect(failure).toBe(offline);
  },
);

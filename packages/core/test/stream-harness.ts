import { expect } from "bun:test";

import { defineExtension, Fault, isStream, ManualClock, Runtime } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { z } from "zod";

export async function nativeSlowReader() {
  const effects: number[] = [];
  const runtime = new Runtime({ database: ":memory:" });
  const numbers = defineExtension({
    name: "numbers",
    activate(lake) {
      lake.commands({
        name: "numbers",
        description: "Read numbers",
        commands: {
          list: {
            description: "List numbers",
            input: Schema.Struct({}),
            output: Schema.FiniteFromString,
            stream: true,
            handler: () =>
              Effect.succeed(
                Stream.make(1, Number.NaN, 3).pipe(
                  Stream.tap((value) =>
                    Effect.sync(() => {
                      effects.push(value);
                    }),
                  ),
                ),
              ),
          },
          count: {
            description: "Count numbers",
            input: Schema.Struct({}),
            handler: () => Effect.succeed(3),
          },
        },
      });
    },
  });
  try {
    await runtime.start([numbers()]);
    expect(runtime.discovery("numbers")).toMatchObject([{ stream: true }]);
    expect(runtime.discovery("numbers", "help", ["list"])).toMatchObject([{ stream: true }]);
    expect(runtime.discovery("numbers", "help", ["count"])).toMatchObject([{ stream: false }]);
    expect(await runtime.invoke("numbers", ["count"], { argv: true })).toBe(3);
    const reader = iterator(await runtime.invoke("numbers", ["list"], { argv: true }));
    expect(effects).toEqual([]);
    expect(await reader.next()).toEqual({ done: false, value: "1" });
    // Let any incorrectly forked eager pull run without a timing threshold.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(effects).toEqual([1]);
    expect(await rejected(reader.next())).toMatchObject({ code: "validation" });
    expect(await reader.next()).toMatchObject({ done: true });
    expect(effects).toEqual([1, Number.NaN]);
  } finally {
    await runtime.stop();
  }
}

export async function nativeCompetingReasons() {
  const clock = new ManualClock(100);
  const runtime = new Runtime({ database: ":memory:", clock });
  const reasons = new Map<string, string | undefined>();
  const pulls: string[] = [];
  const enteredWake = Promise.withResolvers<void>();
  const releaseWake = Promise.withResolvers<void>();
  const releaseFinalizer = Promise.withResolvers<void>();
  let finalizerSettled = false;
  const streams = defineExtension({
    name: "competing",
    activate(lake) {
      lake.op({
        name: "competing",
        description: "Hold stream after one item",
        cli: false,
        input: Schema.String,
        stream: true,
        handler: (name, call) =>
          Effect.succeed(
            Stream.concat(
              Stream.fromEffect(
                Effect.sync(() => {
                  pulls.push(name);
                  return {
                    name,
                    deadline: call.deadline,
                    identity: call.identity,
                    requestId: call.requestId,
                  };
                }),
              ),
              Stream.fromEffect(Effect.never),
            ).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  reasons.set(name, call.reason);
                }).pipe(
                  Effect.andThen(
                    name === "stays"
                      ? Effect.tryPromise(() => releaseFinalizer.promise).pipe(
                          Effect.orDie,
                          Effect.tap(() =>
                            Effect.sync(() => {
                              finalizerSettled = true;
                            }),
                          ),
                        )
                      : Effect.void,
                  ),
                ),
              ),
            ),
          ),
      });
    },
  });
  const caller = new AbortController();
  try {
    await runtime.start([
      streams(),
      {
        name: "held-wake",
        activate(ctx) {
          ctx.scheduler.register("held", async () => {
            enteredWake.resolve();
            await releaseWake.promise;
          });
        },
      },
    ]);
    runtime.scheduler.schedule("held-wake", 100, "held");
    clock.advance(100);
    await enteredWake.promise;
    const open = async (name: string, timeoutMs: number, signal?: AbortSignal) =>
      iterator(
        await runtime.invoke("competing", name, {
          identity: name,
          requestId: "same",
          timeoutMs,
          ...(signal === undefined ? {} : { signal }),
        }),
      );
    const [held, leaves, stays] = await Promise.all([
      open("held", 50),
      open("leaves", 50, caller.signal),
      open("stays", 100),
    ]);
    expect(pulls).toEqual([]);
    expect((await held.next()).value).toEqual({
      name: "held",
      deadline: 150,
      identity: "held",
      requestId: "same",
    });
    await leaves.next();
    await stays.next();
    const cancelled = rejected(leaves.next());
    const stopping = rejected(stays.next());
    const gone = new Fault("cancelled", "Caller disconnected");
    caller.abort(gone);
    expect(await cancelled).toBe(gone);
    expect(reasons.has("stays")).toBe(false);
    clock.advance(150);
    expect(reasons.get("held")).toBe("deadline");
    const stop = runtime.stop();
    expect(await stopping).toMatchObject({ code: "drained" });
    expect(finalizerSettled).toBe(false);
    releaseFinalizer.resolve();
    releaseWake.resolve();
    await stop;
    expect(finalizerSettled).toBe(true);
    clock.advance(200);
    expect(await rejected(held.next())).toMatchObject({ code: "deadline" });
    expect(Object.fromEntries(reasons)).toEqual({
      leaves: "disconnect",
      held: "deadline",
      stays: "shutdown",
    });
    expect(await held.next()).toMatchObject({ done: true });
    expect(await stays.next()).toMatchObject({ done: true });
    expect(pulls).toEqual(["held", "leaves", "stays"]);
    expect(runtime.errors).toEqual([]);
  } finally {
    releaseFinalizer.resolve();
    releaseWake.resolve();
    await runtime.stop();
  }
}

export async function nativeLateFailure() {
  const timers = new ManualClock(0);
  let now = 0;
  const reasons: Array<string | undefined> = [];
  let handlers = 0;
  const runtime = new Runtime({
    database: ":memory:",
    clock: { now: () => now, arm: timers.arm.bind(timers) },
  });
  const failure = new Fault("retired", "Route moved");
  const fixture = defineExtension({
    name: "native-refusal",
    activate(lake) {
      lake.op({
        name: "refusal",
        description: "Fail during a pull",
        cli: false,
        stream: true,
        input: Schema.Literals(["fault", "defect", "on-time", "no-finalizer"]),
        handler: (mode, call) => {
          handlers++;
          const items = Stream.concat(
            Stream.succeed(1),
            Stream.fromEffect(
              Effect.sync(() => {
                // Like a producer still on the JS stack: the clock advances but the timer cannot run.
                if (mode !== "on-time") now += 50;
                if (mode === "defect") throw new Error("Late defect");
              }).pipe(Effect.andThen(Effect.fail(failure))),
            ),
          );
          return Effect.succeed(
            mode === "no-finalizer"
              ? items
              : items.pipe(
                  Stream.ensuring(
                    Effect.sync(() => {
                      reasons.push(call.reason);
                    }),
                  ),
                ),
          );
        },
      });
    },
  });
  try {
    await runtime.start([fixture()]);
    for (const mode of ["on-time", "fault", "defect", "no-finalizer"]) {
      const reader = iterator(await runtime.invoke("refusal", mode, { timeoutMs: 50 }));
      expect(await reader.next()).toEqual({ done: false, value: 1 });
      const error = await rejected(reader.next());
      if (mode === "on-time") expect(error).toBe(failure);
      else
        expect(error).toMatchObject({ code: "deadline", message: "Op deadline exceeded: refusal" });
      expect(await reader.next()).toMatchObject({ done: true });
    }
    expect(reasons).toEqual([undefined, "deadline", "deadline"]);
    const diagnostics = runtime.errors.length;
    const gone = new Fault("cancelled", "Left before admission");
    expect(
      await rejected(runtime.invoke("refusal", "on-time", { signal: AbortSignal.abort(gone) })),
    ).toBe(gone);
    expect(handlers).toBe(4);
    expect(runtime.errors).toHaveLength(diagnostics);
  } finally {
    await runtime.stop();
  }
}

function iterator(value: unknown): AsyncIterator<unknown> {
  if (!isStream(value)) throw new Error("Expected a streaming invocation");
  return value[Symbol.asyncIterator]();
}

async function rejected(result: Promise<unknown>) {
  try {
    await result;
  } catch (error) {
    return z.instanceof(Error).parse(error);
  }
  throw new Error("Expected a terminal fault");
}

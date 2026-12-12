import { expect } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineExtension, defineWake, Fault, ManualClock, Runtime, type Host } from "@botlake/core";
import {
  defineExtension as definePromiseExtension,
  defineWake as definePromiseWake,
} from "@botlake/core/promise";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { z } from "zod";

import { eventually, rejected } from "../../../../tests/blackbox/assert.ts";

const nativePayload = Schema.FiniteFromString.check(Schema.isGreaterThan(0));
const promisePayload = z
  .string()
  .regex(/^[1-9]\d*$/u)
  .transform(Number);
const nativeWake = defineWake({ name: "work/retry", payload: nativePayload });
const promiseWake = definePromiseWake({ name: nativeWake.name, payload: promisePayload });
const asyncWake = definePromiseWake({
  name: "work/async",
  payload: z.string().refine(async () => true),
});
// A parser that throws instead of returning issues is just as terminal.
const nativeThrows = defineWake({
  name: "work/throws",
  payload: Schema.String.check(Schema.makeFilter((value) => value !== "explode" || explode())),
});
const promiseThrows = definePromiseWake({
  name: nativeThrows.name,
  payload: standard<string>((value) => (value === "explode" ? explode() : { value: "fine" })),
});

function explode(): never {
  throw new Error("parser threw");
}

function standard<T>(
  validate: (value: unknown) => StandardSchemaV1.Result<T> | Promise<StandardSchemaV1.Result<T>>,
): StandardSchemaV1<T, T> {
  return { "~standard": { version: 1, vendor: "fixture", validate } };
}

export async function interruptedWake() {
  const dir = await mkdtemp(join(tmpdir(), "botlake-wake-stop-"));
  const clock = new ManualClock();
  const database = join(dir, "world.db");
  const entered = Promise.withResolvers<void>();
  const attempts: number[] = [];
  const extension = defineExtension({
    name: "held-wake",
    activate(lake) {
      lake.onWake(nativeWake, (value) => {
        attempts.push(value);
        if (attempts.length > 1) return Effect.void;
        entered.resolve();
        return Effect.never;
      });
    },
  });
  const initial = new Runtime({ database, clock });
  try {
    await initial.start([extension()]);
    const generation = initial.scheduler.schedule("held", 0, nativeWake.name, "7");
    clock.advance(0);
    await entered.promise;
    await initial.stop();
    expect(initial.errors).toEqual([]);
    const reopened = new Runtime({ database, clock });
    try {
      await reopened.start([extension()]);
      const [pending] = reopened.scheduler.pending();
      if (pending === undefined) throw new Error("Interrupted wake was lost");
      expect(pending.generation).toBe(generation);
      expect(reopened.scheduler.history()).toEqual([]);
      clock.advance(pending.at);
      await reopened.drain();
      expect(attempts).toEqual([7, 7]);
      expect(reopened.scheduler.history()).toMatchObject([{ generation, status: "completed" }]);
    } finally {
      await reopened.stop();
    }
  } finally {
    await initial.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function wakeRestart(author: "native" | "promise") {
  const dir = await mkdtemp(join(tmpdir(), "botlake-handle-wake-"));
  const clock = new ManualClock();
  const database = join(dir, "world.db");
  const attempts: number[] = [];
  const native = defineExtension({
    name: "retry",
    activate(lake) {
      lake.onWake(nativeWake, (number) =>
        Effect.sync(() => {
          attempts.push(number);
        }),
      );
      lake.onWake(nativeThrows, () => Effect.die(new Error("handler must not run")));
      lake.op({
        name: "schedule",
        description: "Schedule a wake",
        cli: false,
        input: Schema.Finite,
        handler: (input) =>
          lake
            .write((tx) => {
              tx.graph.add({ title: "scheduled" });
              tx.wakes.schedule("work", 10, nativeWake, input);
            })
            .pipe(Effect.as(null)),
      });
    },
  });
  const promise = definePromiseExtension({
    name: "retry",
    activate(lake) {
      lake.onWake(promiseWake, (number) => {
        attempts.push(number);
      });
      lake.onWake(asyncWake, () => {});
      lake.onWake(promiseThrows, () => {
        throw new Error("handler must not run");
      });
      lake.op({
        name: "schedule",
        description: "Schedule a wake",
        cli: false,
        input: z.string(),
        handler(input) {
          lake.write((tx) => {
            tx.graph.add({ title: "scheduled" });
            tx.wakes.schedule("work", 10, input === "async" ? asyncWake : promiseWake, input);
          });
          return null;
        },
      });
    },
  });
  const initial = new Runtime({ database, clock });
  try {
    await initial.start([(author === "native" ? native : promise)()]);
    const fault = z.object({
      code: z.string(),
      details: z.array(z.object({ message: z.string() })).min(1),
    });
    expect(
      fault.parse(await rejected(initial.invoke("schedule", author === "native" ? 0 : "0"))).code,
    ).toBe("validation");
    if (author === "promise") {
      expect(await rejected(initial.invoke("schedule", "async"))).toMatchObject({
        code: "validation",
        message: "Wake schemas must validate synchronously",
      });
    }
    expect(initial.graph.count()).toBe(0);
    expect(initial.scheduler.pending()).toEqual([]);
    expect(await initial.invoke("schedule", author === "native" ? 7 : "7")).toBeNull();
    // Rows an older writer left behind: one fails the schema, one makes the parser throw.
    const bad = initial.scheduler.schedule("old-payload", 10, nativeWake.name, "incompatible");
    const thrown = initial.scheduler.schedule("throws", 10, nativeThrows.name, "explode");
    const scheduled = initial.scheduler.pending().find(({ key }) => key === "work");
    expect(scheduled?.payload).toBe("7");
    await initial.stop();
    const restored = new Runtime({ database, clock });
    try {
      await restored.start([(author === "native" ? promise : native)()]);
      clock.advance(10);
      await restored.drain();
      expect(attempts).toEqual([7]);
      expect(restored.scheduler.pending()).toEqual([]);
      const history = z
        .array(
          z.object({ generation: z.string(), status: z.string(), error: z.string().nullable() }),
        )
        .parse(restored.scheduler.history());
      expect(history.find((row) => row.generation === scheduled?.generation)).toMatchObject({
        status: "completed",
      });
      expect(history.find((row) => row.generation === bad)).toMatchObject({ status: "failed" });
      expect(history.find((row) => row.generation === thrown)).toMatchObject({ status: "failed" });
      const reported = z
        .array(z.object({ generation: z.string(), attempts: z.number(), cause: z.unknown() }))
        .parse(restored.errors);
      expect(reported.map((row) => `${row.generation} ${row.attempts}`).toSorted()).toEqual(
        [`${bad} 1`, `${thrown} 1`].toSorted(),
      );
      const issues = fault.parse(reported.find(({ generation }) => generation === bad)?.cause);
      expect(issues.code).toBe("validation");
      expect(history.find((row) => row.generation === bad)?.error).toContain(
        JSON.stringify(issues.details[0]?.message),
      );
      clock.advance(2_000);
      await restored.drain();
      expect(restored.scheduler.history()).toHaveLength(3);
    } finally {
      await restored.stop();
    }
  } finally {
    await initial.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function promiseWakeInput() {
  const clock = new ManualClock();
  const runtime = new Runtime({ database: ":memory:", clock });
  const delivered: number[] = [];
  let alias: { n: number } | undefined;
  // Validators may mutate what they check, or an alias of it; scheduling persists the input
  // the caller passed, as it was before any validation ran.
  const counter = definePromiseWake({
    name: "work/counter",
    payload: standard<{ n: number }>((value) => {
      if (typeof value !== "object" || value === null || !("n" in value))
        return { issues: [{ message: "expected { n }" }] };
      if (typeof value.n !== "number") return { issues: [{ message: "expected a number" }] };
      value.n += 1;
      if (alias !== undefined) alias.n += 1;
      return { value: { n: value.n } };
    }),
  });
  const extension = definePromiseExtension({
    name: "counter",
    activate(lake) {
      lake.onWake(counter, ({ n }) => {
        delivered.push(n);
      });
      lake.op({
        name: "schedule",
        description: "Schedule a counter",
        cli: false,
        input: z.object({ n: z.number() }),
        handler(input) {
          alias = input;
          lake.write((tx) => {
            tx.wakes.schedule("counter", 10, counter, input);
          });
          alias = undefined;
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([extension()]);
    expect(await runtime.invoke("schedule", { n: 7 })).toBeNull();
    expect(runtime.scheduler.pending()).toMatchObject([{ payload: { n: 7 } }]);
    clock.advance(10);
    await runtime.drain();
    expect(delivered).toEqual([8]);
    expect(Object.keys(counter)).toEqual(["name", "parse"]);
  } finally {
    await runtime.stop();
  }
}

function circularIssues(): Fault {
  const details: Record<string, Fault["details"]> = {};
  Object.assign(details, { self: details });
  return new Fault("validation", "Circular issues", details);
}

const revoked = Proxy.revocable({}, {});
revoked.revoke();

/** Thrown values that defeat printing, with the history line each still gets. */
export const unprintable: readonly (readonly [kind: string, thrown: unknown, line: string])[] = [
  [
    "a null-prototype object with only Symbol keys",
    { __proto__: null, [Symbol("odd")]: 1 },
    "[object Object]",
  ],
  ["a Symbol", Symbol("odd"), "Symbol(odd)"],
  [
    "an object whose coercion and tag getter throw",
    {
      [Symbol.toPrimitive]: explode,
      get [Symbol.toStringTag]() {
        return explode();
      },
    },
    "Unprintable object",
  ],
  ["a revoked proxy", revoked.proxy, "Unprintable object"],
  ["a fault with circular issues", circularIssues(), "Fault: Circular issues"],
];

/** Any thrown value is recorded as terminal, never kills the driver and is never redelivered. */
export async function unprintableParseFailure(_kind: string, thrown: unknown, line: string) {
  const dir = await mkdtemp(join(tmpdir(), "botlake-handle-unprintable-"));
  const database = join(dir, "world.db");
  const clock = new ManualClock();
  const fatal: Error[] = [];
  let parsed = 0;
  const odd = definePromiseWake({
    name: "work/odd",
    payload: standard<string>(() => {
      parsed++;
      throw thrown;
    }),
  });
  const extension = definePromiseExtension({
    name: "odd",
    activate(lake) {
      lake.onWake(odd, () => {});
    },
  });
  function onFatal(error: Error) {
    fatal.push(error);
  }
  const first = new Runtime({ database, clock, onFatal });
  try {
    await first.start([extension()]);
    const generation = first.scheduler.schedule("odd", 10, odd.name, "anything");
    clock.advance(10);
    await first.drain();
    expect(first.scheduler.pending()).toEqual([]);
    expect(first.scheduler.history()).toMatchObject([
      { generation, status: "failed", error: line },
    ]);
    expect(first.errors).toHaveLength(1);
    const [reported] = first.errors;
    expect(reported instanceof Error && Object.is(reported.cause, thrown)).toBe(true);
    await first.stop();
    const second = new Runtime({ database, clock, onFatal });
    try {
      await second.start([extension()]);
      clock.advance(2_000);
      await second.drain();
      expect(parsed).toBe(1);
      expect(second.errors).toEqual([]);
      expect(fatal).toEqual([]);
    } finally {
      await second.stop();
    }
  } finally {
    await first.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Shutdown closes the Host before a native request's finalizer runs, so it cannot commit. */
export async function finalizerAfterStop() {
  const runtime = new Runtime({ database: ":memory:" });
  const entered = Promise.withResolvers<void>();
  let captured: Host | undefined;
  let aborted: boolean | undefined;
  let refused: unknown;
  const extension = defineExtension({
    name: "finalizer",
    activate(lake) {
      lake.onStart(
        lake.callback({
          label: "capture",
          run(host) {
            captured = host;
          },
          settle() {},
        }),
      );
      lake.op({
        name: "hold",
        description: "Hold until shutdown, then try to write",
        cli: false,
        input: Schema.Null,
        handler: () =>
          Effect.sync(entered.resolve).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                aborted = captured?.signal.aborted;
                try {
                  captured?.write((tx) => tx.graph.add({ title: "after stop" }));
                } catch (error) {
                  refused = error;
                }
              }),
            ),
          ),
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = rejected(runtime.invoke("hold", null));
    await entered.promise;
    await runtime.stop();
    expect(await reply).toMatchObject({ code: "drained" });
    expect(aborted).toBe(true);
    expect(refused).toMatchObject({ code: "drained" });
  } finally {
    await runtime.stop();
  }
}

/** settle is one synchronous transaction: a deferred settle is refused and commits nothing. */
export async function asynchronousSettle() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = defineExtension({
    name: "native-settle",
    activate(lake) {
      lake.op({
        name: "native-record",
        description: "Settle asynchronously",
        cli: false,
        input: Schema.Null,
        handler: () =>
          lake
            .callback({
              label: "async",
              run: () => "done",
              // @ts-expect-error -- settle runs in one synchronous transaction.
              async settle(tx) {
                tx.graph.add({ title: "native before await" });
                await Promise.resolve();
                tx.graph.add({ title: "native after await" });
              },
            })
            .pipe(Effect.as(null)),
      });
    },
  });
  const promise = definePromiseExtension({
    name: "promise-settle",
    activate(lake) {
      lake.op({
        name: "promise-record",
        description: "Settle asynchronously",
        cli: false,
        input: z.null(),
        async handler() {
          await lake.callback({
            label: "async",
            run: () => "done",
            // @ts-expect-error -- settle runs in one synchronous transaction.
            async settle(tx) {
              tx.graph.add({ title: "promise before await" });
              await Promise.resolve();
              tx.graph.add({ title: "promise after await" });
            },
          });
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([native(), promise()]);
    expect(await rejected(runtime.invoke("native-record", null))).toMatchObject({
      code: "transaction",
    });
    expect(await rejected(runtime.invoke("promise-record", null))).toMatchObject({
      code: "transaction",
    });
    await runtime.drain();
    expect(runtime.graph.count()).toBe(0);
    const reported = runtime.errors.map(String);
    expect(reported).toContain("Error: native-settle callback async settlement");
    expect(reported).toContain("Error: promise-settle callback async settlement");
  } finally {
    await runtime.stop();
  }
}

/**
 * Stopping a lake while ops wait on callbacks that honour host.signal is expected, in both
 * APIs: nothing is settled and nothing is reported.
 */
export async function politeCallbacksStopQuietly() {
  const runtime = new Runtime({ database: ":memory:" });
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  let settlements = 0;
  async function polite(host: Host, ready: PromiseWithResolvers<void>): Promise<string> {
    ready.resolve();
    await new Promise((resolve) => {
      host.signal.addEventListener("abort", resolve);
    });
    host.signal.throwIfAborted();
    return "unreachable";
  }
  const native = defineExtension({
    name: "native-polite",
    activate(lake) {
      lake.op({
        name: "native-wait",
        description: "Wait on a polite callback",
        cli: false,
        input: Schema.Null,
        handler: () =>
          lake
            .callback({
              label: "polite",
              run: (host) => polite(host, entered[0]),
              settle() {
                settlements++;
              },
            })
            .pipe(Effect.as(null)),
      });
    },
  });
  const promise = definePromiseExtension({
    name: "promise-polite",
    activate(lake) {
      lake.op({
        name: "promise-wait",
        description: "Wait on a polite callback",
        cli: false,
        input: z.null(),
        async handler() {
          await lake.callback({
            label: "polite",
            run: (host) => polite(host, entered[1]),
            settle() {
              settlements++;
            },
          });
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([native(), promise()]);
    const replies = [
      rejected(runtime.invoke("native-wait", null)),
      rejected(runtime.invoke("promise-wait", null)),
    ];
    await Promise.all(entered.map(({ promise: ready }) => ready));
    await runtime.stop();
    for (const reply of await Promise.all(replies))
      expect(reply).toMatchObject({ code: "drained" });
    await Bun.sleep(20);
    expect(settlements).toBe(0);
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
  }
}

/** Once the lake starts stopping, onStopping cannot start new work. */
export async function stoppingRefusesNewWork() {
  const runtime = new Runtime({ database: ":memory:" });
  const ran: string[] = [];
  const refusals: Promise<unknown>[] = [];
  const promise = definePromiseExtension({
    name: "promise-late",
    activate(lake) {
      lake.onStopping(() => {
        refusals.push(
          rejected(
            lake.background("late", () => {
              ran.push("background");
            }),
          ),
          rejected(
            lake.callback({
              label: "late",
              run: () => {
                ran.push("callback");
              },
              settle() {
                ran.push("settle");
              },
            }),
          ),
        );
      });
    },
  });
  try {
    await runtime.start([promise()]);
    await runtime.stop();
    const errors = await Promise.all(refusals);
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toMatchObject({ code: "drained" });
    expect(ran).toEqual([]);
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
  }
}

export async function nativeCallback() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = defineExtension({
    name: "native-work",
    activate(lake) {
      lake.guard((change) => {
        if (change.kind === "node" && change.after?.attributes["owned"] === true)
          throw new Fault("fixture", "owner-only write");
      });
      lake.op({
        name: "record",
        description: "Run an owner callback",
        cli: false,
        input: Schema.Boolean,
        handler: (allowed) =>
          lake
            .callback({
              label: "record",
              run: (host: Host) => {
                if (!allowed)
                  return host.write(
                    (tx) => tx.graph.add({ title: "refused", attributes: { owned: true } }).title,
                  );
                return Effect.sync(() => host.read((tx) => String(tx.graph.count())));
              },
              settle(tx, outcome) {
                const title =
                  outcome.kind === "returned" ? `returned ${outcome.value}` : String(outcome.error);
                tx.graph.add({ title, attributes: { owned: true } });
              },
            })
            .pipe(Effect.as(null)),
      });
    },
  });
  try {
    await runtime.start([native()]);
    expect(await runtime.invoke("record", false)).toBeNull();
    expect(await runtime.invoke("record", true)).toBeNull();
    expect(
      runtime.graph
        .all()
        .map(({ title }) => title)
        .toSorted(),
    ).toEqual(["Fault: owner-only write", "returned 1"]);
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
  }
}

export async function promiseCallback() {
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<string>();
  const settled = Promise.withResolvers<void>();
  const client = new AbortController();
  const runtime = new Runtime({ database: ":memory:" });
  const extension = definePromiseExtension({
    name: "owner-callback",
    activate(lake) {
      lake.op({
        name: "record",
        description: "Wait for a callback",
        cli: false,
        input: z.null(),
        async handler() {
          await lake.callback({
            label: "survives request",
            run(host) {
              entered.resolve(host.signal);
              return release.promise;
            },
            settle(tx, outcome) {
              if (outcome.kind !== "returned") throw outcome.error;
              // Joining checks that settlement still has a live caller after disconnect.
              lake.join(tx, (joined) => joined.graph.add({ title: outcome.value }));
              settled.resolve();
            },
          });
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = rejected(runtime.invoke("record", null, { signal: client.signal }));
    const signal = await entered.promise;
    const disconnected = new Error("client gone");
    client.abort(disconnected);
    expect(await reply).toBe(disconnected);
    expect(signal.aborted).toBe(false);
    release.resolve("recorded once");
    await settled.promise;
    expect(runtime.graph.all().map(({ title }) => title)).toEqual(["recorded once"]);
    expect(runtime.errors).toEqual([]);
  } finally {
    release.resolve("");
    await runtime.stop();
  }
}

/**
 * Background Effects are interrupted at stop; callbacks are told through host.signal and
 * awaited. Shutdown abandons what outlives the budget, and late outcomes are refused and
 * reported once.
 */
export async function boundedWork() {
  const dir = await mkdtemp(join(tmpdir(), "botlake-handle-work-"));
  const database = join(dir, "world.db");
  const runtime = new Runtime({ database });
  const entered = {
    masked: Promise.withResolvers<void>(),
    idle: Promise.withResolvers<void>(),
    nativeCallback: Promise.withResolvers<void>(),
    foreignCallback: Promise.withResolvers<AbortSignal>(),
    honours: Promise.withResolvers<void>(),
  };
  const released = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<Fault | null>();
  const order: string[] = [];
  const signals: AbortSignal[] = [];
  let idleInterrupted = false;
  let settlements = 0;
  const native = defineExtension({
    name: "native-owner",
    activate(lake) {
      lake.onStopping(() => {
        order.push("native revoked");
      });
      lake.onStart(lake.background("defect", Effect.die(new Error("unexpected"))));
      lake.onStart(
        lake.background(
          "idle",
          Effect.sync(() => {
            entered.idle.resolve();
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                idleInterrupted = true;
              }),
            ),
          ),
        ),
      );
      lake.onStart(
        lake.background(
          "masked",
          Effect.gen(function* () {
            entered.masked.resolve();
            yield* Effect.promise(() => released.promise);
            const result = yield* lake
              .write((tx) => tx.graph.add({ title: "too late" }))
              .pipe(Effect.match({ onSuccess: () => null, onFailure: (fault) => fault }));
            refused.resolve(result);
          }).pipe(Effect.uninterruptible),
        ),
      );
      // An interruptible callback Effect: only a callback that Core never interrupts can
      // still report the outcome it returns after stop.
      lake.onStart(
        lake.background(
          "launch",
          lake.callback({
            label: "deaf",
            run: () =>
              Effect.sync(() => {
                entered.nativeCallback.resolve();
              }).pipe(Effect.andThen(Effect.promise(() => released.promise)), Effect.as("late")),
            settle() {
              settlements++;
            },
          }),
        ),
      );
    },
  });
  const promise = definePromiseExtension({
    name: "promise-owner",
    activate(lake) {
      lake.onStopping(() => {
        order.push("promise revoked");
      });
      lake.onStart(
        (host) => {
          signals.push(host.signal);
        },
        () => {
          order.push("promise cleanup");
        },
      );
      lake.onStart(() =>
        lake.background("failure", () => {
          throw new Fault("fixture", "failed");
        }),
      );
      lake.onStart(() =>
        lake.background("foreign", async (host) => {
          signals.push(host.signal);
          await lake.callback({
            label: "deaf callback",
            run(callbackHost) {
              entered.foreignCallback.resolve(callbackHost.signal);
              return released.promise;
            },
            settle(tx) {
              settlements++;
              tx.graph.add({ title: "too late" });
            },
          });
        }),
      );
      // Throwing the stop's own reason is the expected answer to it: nothing to report.
      lake.onStart(() =>
        lake.background("polite", async () => {
          await lake.callback({
            label: "honours stop",
            async run(host) {
              entered.honours.resolve();
              await new Promise((resolve) => {
                host.signal.addEventListener("abort", resolve);
              });
              host.signal.throwIfAborted();
            },
            settle() {
              settlements++;
            },
          });
        }),
      );
    },
  });
  try {
    await runtime.start([native(), promise()]);
    const [foreignSignal] = await Promise.all([
      entered.foreignCallback.promise,
      entered.masked.promise,
      entered.idle.promise,
      entered.nativeCallback.promise,
      entered.honours.promise,
    ]);
    signals.push(foreignSignal);
    expect(new Set(signals).size).toBe(1);
    const began = performance.now();
    const stopError = await rejected(runtime.stop());
    expect(performance.now() - began).toBeLessThan(3_500);
    expect(order).toEqual(["promise revoked", "native revoked", "promise cleanup"]);
    expect(idleInterrupted).toBe(true);
    expect(foreignSignal.reason).toMatchObject({ code: "drained" });
    if (!(stopError instanceof AggregateError)) throw stopError;
    expect(stopError.errors.map(String).toSorted()).toEqual([
      "Error: Shutdown abandoned native-owner background masked",
      "Error: Shutdown abandoned native-owner callback deaf",
      "Error: Shutdown abandoned promise-owner callback deaf callback",
    ]);
    released.resolve();
    expect(await refused.promise).toMatchObject({ code: "drained" });
    await until(() => runtime.errors.length >= 4);
    expect(settlements).toBe(0);
    expect(runtime.errors.map(String).toSorted()).toEqual([
      "Error: native-owner background defect",
      "Error: native-owner callback deaf: late outcome was not settled",
      "Error: promise-owner background failure",
      "Error: promise-owner callback deaf callback: late outcome was not settled",
    ]);
    const reopened = new Runtime({ database });
    try {
      expect(reopened.graph.count()).toBe(0);
    } finally {
      await reopened.stop();
    }
  } finally {
    released.resolve();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!done()) {
    if (performance.now() > deadline) throw new Error("Condition not reached in 2s");
    await Bun.sleep(5);
  }
}

/** A local peer that answers only when told, so a test can watch its connections. */
export async function silentPeer() {
  const dir = await mkdtemp(join(tmpdir(), "botlake-handle-peer-"));
  const socket = join(dir, "peer.sock");
  const arrivals = new Map<string, PromiseWithResolvers<Socket>>();
  const connections = new Set<Socket>();
  const server = createServer((connection) => {
    connections.add(connection);
    connection.on("close", () => {
      connections.delete(connection);
    });
    let buffer = "";
    connection.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const { operation } = z
        .object({ operation: z.string() })
        .parse(JSON.parse(buffer.slice(0, newline)));
      arrival(operation).resolve(connection);
    });
  });
  server.listen(socket);
  await once(server, "listening");
  return {
    socket,
    arrived: (operation: string) => arrival(operation).promise,
    async close() {
      for (const connection of connections) connection.destroy();
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };

  function arrival(operation: string) {
    const existing = arrivals.get(operation);
    if (existing !== undefined) return existing;
    const created = Promise.withResolvers<Socket>();
    arrivals.set(operation, created);
    return created;
  }
}

export async function closedWithin(connections: readonly Socket[], ms = 1_000): Promise<void> {
  const closed = Promise.all(connections.map((connection) => once(connection, "close")));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("Caller left but peer sockets stayed open"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/** An async op validator runs as the caller, so its peer wait ends when the caller leaves. */
export async function validatorFollowsCaller() {
  const peer = await silentPeer();
  const client = new AbortController();
  const runtime = new Runtime({ database: ":memory:", botlakeSocket: peer.socket });
  const extension = definePromiseExtension({
    name: "promise-validator",
    activate(lake) {
      lake.op({
        name: "validate",
        description: "Validate against the transport",
        cli: false,
        input: standard<null>(async () => {
          await lake.processes.listOwned("validator");
          return { value: null };
        }),
        handler: () => null,
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = rejected(runtime.invoke("validate", null, { signal: client.signal }));
    const connection = await peer.arrived("process.list-owned");
    const closed = closedWithin([connection]);
    const reason = new Error("caller left");
    client.abort(reason);
    expect(await reply).toBe(reason);
    await closed;
  } finally {
    client.abort();
    await runtime.stop();
    await peer.close();
  }
}

/** Work the lake owns does not inherit the caller that started it. */
export async function ownedWorkOutlivesCaller() {
  const peer = await silentPeer();
  const client = new AbortController();
  const outcome = Promise.withResolvers<unknown>();
  const runtime = new Runtime({ database: ":memory:", botlakeSocket: peer.socket });
  const extension = definePromiseExtension({
    name: "promise-owned",
    activate(lake) {
      lake.op({
        name: "start",
        description: "Start owned work, then wait for the caller to leave",
        cli: false,
        input: z.null(),
        async handler(_input, call) {
          await lake.background("hold", async () => {
            const owned = await lake.processes.listOwned("owned");
            outcome.resolve(owned);
          });
          await new Promise((resolve) => {
            call.signal.addEventListener("abort", resolve);
          });
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = rejected(runtime.invoke("start", null, { signal: client.signal }));
    const connection = await peer.arrived("process.list-owned");
    client.abort(new Error("caller left"));
    await reply;
    connection.write(`${JSON.stringify({ ok: true, result: [] })}\n`);
    expect(await outcome.promise).toEqual([]);
    expect(runtime.errors).toEqual([]);
  } finally {
    client.abort();
    await runtime.stop();
    await peer.close();
  }
}

/** An injected client serves every face; the socket serves only what nothing injected. */
export async function oneBackendPerCapability() {
  const route = { path: "/injected", name: "target" };
  const unused = () => Promise.reject(new Fault("fixture", "unused"));
  const launched = Promise.withResolvers<never>();
  const called = Promise.withResolvers<never>();
  const entered = {
    launch: Promise.withResolvers<void>(),
    call: Promise.withResolvers<AbortSignal>(),
  };
  const runtime = new Runtime({
    database: ":memory:",
    botlakeSocket: join(tmpdir(), "botlake-handle-missing.sock"),
    peers: {
      resolve: async () => route,
      call(_target, _op, _input, options) {
        if (options?.signal !== undefined) entered.call.resolve(options.signal);
        return called.promise;
      },
      watch() {
        throw new Fault("fixture", "unused");
      },
    },
    processes: {
      launch() {
        entered.launch.resolve();
        return launched.promise;
      },
      get: unused,
      listOwned: unused,
      cancel: unused,
      acknowledge: unused,
    },
  });
  const native = defineExtension({
    name: "native-route",
    activate(lake) {
      lake.op({
        name: "native-resolve",
        description: "Resolve through the native face",
        cli: false,
        input: Schema.String,
        handler: (target) =>
          lake.peers
            .resolve(target)
            .pipe(Effect.mapError(({ code, message }) => new Fault(code, message))),
      });
    },
  });
  const promise = definePromiseExtension({
    name: "promise-route",
    activate(lake) {
      lake.op({
        name: "promise-resolve",
        description: "Resolve through the Promise face",
        cli: false,
        input: z.string(),
        handler: (target) => lake.peers.resolve(target),
      });
      lake.op({
        name: "promise-call",
        description: "Hold an injected peer call",
        cli: false,
        input: z.null(),
        async handler() {
          await lake.peers.call("target", "park", null);
          return null;
        },
      });
      lake.op({
        name: "promise-launch",
        description: "Hold an injected process launch",
        cli: false,
        input: z.null(),
        async handler() {
          await lake.processes.launch({ owner: "fixture", key: "one", command: ["true"] });
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([native(), promise()]);
    expect(await runtime.context.peers.resolve("target")).toEqual(route);
    expect(await runtime.invoke("native-resolve", "target")).toEqual(route);
    expect(await runtime.invoke("promise-resolve", "target")).toEqual(route);

    // Stop releases both waiters at once; Core keeps observing the injected requests.
    const replies = [
      rejected(runtime.invoke("promise-call", null)),
      rejected(runtime.invoke("promise-launch", null)),
    ];
    const [, callSignal] = await Promise.all([entered.launch.promise, entered.call.promise]);
    await runtime.stop();
    for (const reply of replies) expect(await reply).toMatchObject({ code: "drained" });
    expect(callSignal.aborted).toBe(true);
    expect(runtime.errors.map(String).toSorted()).toEqual([
      "Error: injected call target park: foreign work abandoned",
      "Error: injected process launch: foreign work abandoned",
    ]);
    const late = [new Error("late launch"), new Error("late call")];
    launched.reject(late[0]);
    called.reject(late[1]);
    await eventually(
      "both late injected failures to be reported",
      () =>
        late.every((cause) =>
          runtime.errors.some((error) => error instanceof Error && error.cause === cause),
        ),
      5_000,
    );
    expect(runtime.errors).toHaveLength(4);
  } finally {
    await runtime.stop();
  }
}

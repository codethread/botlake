import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { defineOp, Fault, isStream, ManualClock, Runtime } from "@botlake/core";
import { z } from "zod";

import { foreignGraceNanos } from "../../packages/core/src/runtime/shutdown-budget.ts";
import {
  nativeCompetingReasons,
  nativeLateFailure,
  nativeSlowReader,
} from "../../packages/core/test/stream-harness.ts";
import { eventually, rejected } from "./assert.ts";
import { install, requestLine, system } from "./fixtures/system.ts";
import { connectWire } from "./fixtures/wire-client.ts";

/**
 * Product budget: a deadline's terminal must not wait for foreign cleanup, which the product
 * gives this long to settle before it reports the work abandoned.
 */
const foreignGraceMs = Number(foreignGraceNanos / 1_000_000n);

const deadlineFault = { code: "deadline", message: "Op deadline exceeded: parked" };

// The embedded R1 caller resolves Core through the Bun workspace link, not a private dispatcher.
test("Runtime.invoke answers a 50 ms legacy deadline without joining a queued return", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<unknown>();
  const signalled = Promise.withResolvers<unknown>();
  try {
    await runtime.start([
      {
        name: "old-caller",
        activate(ctx) {
          ctx.register(
            defineOp({
              name: "parked",
              input: z.null(),
              output: z.number(),
              stream: true,
              async *handler(_input, _ctx, call) {
                try {
                  call.signal.addEventListener(
                    "abort",
                    () => {
                      signalled.resolve(call.signal.reason);
                    },
                    { once: true },
                  );
                  yield 1;
                  entered.resolve();
                  await release.promise;
                  yield 2;
                } finally {
                  closed.resolve(call.signal.reason);
                }
              },
            }),
          );
        },
      },
    ]);
    const began = performance.now();
    const result = await runtime.invoke("parked", null, { timeoutMs: 50 });
    const reader = iterator(result);
    expect(await reader.next()).toEqual({ done: false, value: 1 });
    const pending = rejected(reader.next());
    await entered.promise;
    const error = await pending;
    expect(error).toMatchObject(deadlineFault);
    expect(performance.now() - began).toBeLessThan(foreignGraceMs);
    expect(await signalled.promise).toBe(error);
    expect(runtime.errors).toEqual([]);

    // Keep next() parked through the foreign grace, then prove that its late value is fenced.
    await eventually("the abandonment report", () => runtime.errors.length > 0);
    expect(runtime.errors).toHaveLength(1);
    const report = z.instanceof(Error).parse(runtime.errors[0]);
    expect(report.message).toContain("Deadline abandoned stream invocation parked");
    expect(report.cause).toBe(error);
    release.resolve();
    expect(await closed.promise).toBe(error);
    expect(await reader.next()).toMatchObject({ done: true });
  } finally {
    release.resolve();
    await runtime.stop();
  }
}, 60_000);

test("legacy EOF does not wait on foreign return near the deadline", async () => {
  const clock = new ManualClock(0);
  const runtime = new Runtime({ database: ":memory:", clock });
  const enteredReturn = Promise.withResolvers<void>();
  const releaseReturn = Promise.withResolvers<IteratorReturnResult<undefined>>();
  try {
    await runtime.start([
      {
        name: "legacy-eof",
        activate(ctx) {
          ctx.register({
            name: "eof",
            stream: true,
            deadline: "standard",
            dependencies: [],
            async invoke() {
              return {
                [Symbol.asyncIterator]() {
                  return {
                    async next() {
                      return { done: true, value: undefined } as const;
                    },
                    return() {
                      enteredReturn.resolve();
                      return releaseReturn.promise;
                    },
                  };
                },
              };
            },
          });
        },
      },
    ]);
    const reader = iterator(await runtime.invoke("eof", null, { timeoutMs: 50 }));
    clock.advance(49);
    const end = reader.next();
    await enteredReturn.promise;
    clock.advance(50);
    expect(await within(end, 250)).toMatchObject({ done: true });
    expect(runtime.errors).toEqual([]);
  } finally {
    releaseReturn.resolve({ done: true, value: undefined });
    await runtime.stop();
  }
});

test("legacy disconnect closes parked and idle iterators without waiting for foreign work", async () => {
  const runtime = new Runtime({ database: ":memory:", clock: new ManualClock(0) });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<IteratorYieldResult<number>>();
  const returned = new Set<string>();
  try {
    await runtime.start([
      {
        name: "legacy-disconnect",
        activate(ctx) {
          ctx.register({
            name: "legacy-disconnect",
            stream: true,
            deadline: "unbounded",
            dependencies: [],
            async invoke(mode) {
              const name = z.string().parse(mode);
              return {
                [Symbol.asyncIterator]() {
                  return {
                    next() {
                      entered.resolve();
                      return release.promise;
                    },
                    async return() {
                      returned.add(name);
                      if (name === "parked") await release.promise;
                      return { done: true, value: undefined } as const;
                    },
                  };
                },
              };
            },
          });
        },
      },
    ]);
    const caller = new AbortController();
    const idleCaller = new AbortController();
    const reader = iterator(
      await runtime.invoke("legacy-disconnect", "parked", { signal: caller.signal }),
    );
    const idle = iterator(
      await runtime.invoke("legacy-disconnect", "unpulled", { signal: idleCaller.signal }),
    );
    const pending = rejected(reader.next());
    await entered.promise;
    const fault = new Fault("cancelled", "Caller disconnected");
    caller.abort(fault);
    idleCaller.abort(fault);
    expect(await within(pending, 250)).toBe(fault);
    await eventually("the abandonment report", () => runtime.errors.length > 0);
    expect([...returned].toSorted()).toEqual(["parked", "unpulled"]);
    expect(runtime.errors).toHaveLength(1);
    const report = z.instanceof(Error).parse(runtime.errors[0]);
    expect(report.message).toContain("Cancellation abandoned stream invocation legacy-disconnect");
    expect(report.cause).toBe(fault);
    release.resolve({ done: false, value: 9 });
    expect(await reader.next()).toMatchObject({ done: true });
    expect(await rejected(idle.next())).toBe(fault);
  } finally {
    release.resolve({ done: false, value: 9 });
    await runtime.stop();
  }
}, 60_000);

test(
  "native failures after the absolute deadline cannot replace the deadline fault",
  nativeLateFailure,
);

test(
  "native streams encode one requested item and validate the item before releasing it",
  nativeSlowReader,
);
test(
  "the first native stream reason survives other callers and lake stop, even while held",
  nativeCompetingReasons,
);

const frame = z.union([
  z.number(),
  z.string(),
  z.object({
    request_id: z.string(),
    stream: z.literal(true).optional(),
    done: z.literal(true).optional(),
    success: z.boolean().optional(),
    error: z
      .object({ code: z.string(), message: z.string(), details: z.json().optional() })
      .optional(),
  }),
]);

test("wire v1 emits one 50 ms deadline terminal for parked and no-wait streams", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("stream-deadlines", ["./ops.js", "./native.js"]);
    await install(workspace, { ...host.packages, effect: "4.2.0", zod: "^4.6.7" });
    await Bun.write(
      join(workspace, "ops.js"),
      `
import { defineOp } from "@botlake/core";
import { z } from "zod";
export default { name: "wire-fixture", activate(ctx) {
  ctx.register(defineOp({ name: "parked", input: z.enum(["park", "finite"]),
    output: z.number(), stream: true, async *handler(mode) {
      yield 1;
      if (mode === "park") await new Promise(() => {});
      await Bun.sleep(80);
      yield 2;
    }
  }));
}};`,
    );
    const trace = join(workspace, "stream-reasons.log");
    await Bun.write(
      join(workspace, "native.js"),
      `
import { appendFileSync } from "node:fs";
import { defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
export default defineExtension({ name: "fast", activate(lake) {
  lake.op({ name: "fast", description: "Produce numbers without waiting", input: Schema.NullOr(Schema.Literal("held")),
    cli: false, stream: true, output: Schema.FiniteFromString,
    handler(mode, call) {
      let next = 0;
      const source = mode === "held"
        ? Stream.concat(Stream.succeed(1), Stream.fromEffect(Effect.never))
        : Stream.fromEffectRepeat(Effect.sync(() => ++next));
      return Effect.succeed(source.pipe(Stream.ensuring(Effect.sync(() => {
        appendFileSync(${JSON.stringify(trace)}, call.reason + "\\n");
      }))));
    }
  });
}})();`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const request = (name: string, input: string | null, timeoutMs: number) =>
      requestLine({
        protocol_version: 1,
        request_id: "same",
        operation: "invoke",
        workspace: "stream-deadlines",
        payload: { name, input, timeout_ms: timeoutMs },
      });
    const wire = async (name: string, input: string | null, timeoutMs: number) => {
      const began = performance.now();
      const text = await host.wire(request(name, input, timeoutMs));
      return {
        frames: text
          .trim()
          .split("\n")
          .map((line) => frame.parse(JSON.parse(line))),
        ms: performance.now() - began,
      };
    };
    const [parked, finite] = await Promise.all([
      wire("parked", "park", 50),
      wire("parked", "finite", 1000),
    ]);
    const fast = await wire("fast", null, 50);
    for (const { frames, ms, first, name } of [
      { ...parked, first: 1, name: "parked" },
      { ...fast, first: "1", name: "fast" },
    ]) {
      // Only the legacy parked iterator has foreign cleanup the terminal must not wait for.
      if (name === "parked") expect(ms).toBeLessThan(foreignGraceMs);
      expect(frames[0]).toMatchObject({ request_id: "same", stream: true });
      expect(frames[1]).toBe(first);
      const terminals = frames.filter((item) => typeof item === "object" && item.done === true);
      expect(terminals).toHaveLength(1);
      expect(frames.at(-1)).toMatchObject({
        request_id: "same",
        done: true,
        success: false,
        error: { code: "deadline", message: `Op deadline exceeded: ${name}` },
      });
    }
    expect(finite.frames.filter((item) => typeof item === "number")).toEqual([1, 2]);
    expect(finite.frames.at(-1)).toMatchObject({ done: true, success: true });

    const socketPath = join(host.home, "botlake.sock");
    const departing = connectWire(socketPath, request("fast", "held", 5000));
    const disconnected = parseFrames(await departing.twoLines);
    departing.socket.destroy();
    expect(disconnected).toHaveLength(2);
    expect(disconnected[0]).toMatchObject({ stream: true });
    expect(disconnected[1]).toBe("1");
    const reasonLog = Bun.file(trace);
    // The earlier 50 ms deadline already recorded its reason; this call's own deadline is 5 s away.
    await eventually(
      "the disconnect reason",
      async () => (await reasonLog.text()).trim().split("\n").length >= 2,
    );
    expect((await reasonLog.text()).trim().split("\n")).toEqual(["deadline", "disconnect"]);

    const connected = connectWire(socketPath, request("fast", "held", 10_000));
    try {
      expect(parseFrames(await connected.twoLines)[1]).toBe("1");
      await host.botlake(["lake", "stop", "--workspace", workspace]);
      const stopped = parseFrames(await connected.finished);
      expect(stopped).toHaveLength(3);
      expect(stopped[2]).toMatchObject({
        request_id: "same",
        done: true,
        success: false,
        error: { code: "lake-stopping", details: { delivery: "uncertain" } },
      });
      expect((await reasonLog.text()).trim().split("\n")).toEqual([
        "deadline",
        "disconnect",
        "shutdown",
      ]);
    } finally {
      connected.socket.destroy();
    }
  } finally {
    await host.close();
  }
}, 60_000);

test("wire sends a deadline terminal before entering a synchronous legacy return", async () => {
  await returnOrder();
}, 60_000);

test.each(["registration", "change"] as const)(
  "a marker watcher error at %s fails the return-order test and leaves no processes",
  async (at) => {
    const injection = {
      at,
      error: new Error("injected watcher error"),
      dir: "",
      pids: [] as number[],
    };
    expect(await rejected(returnOrder(injection))).toBe(injection.error);
    expect(injection.pids).toHaveLength(2);
    // host.close() has awaited the supervisor, which owns the runner.
    expect(injection.pids.filter(alive)).toEqual([]);
    expect(await rejected(stat(injection.dir))).toMatchObject({ code: "ENOENT" });
  },
  60_000,
);

/**
 * The return-order scenario. With `injection`, the marker watcher fails right after it is
 * opened or right after its first change, and the fixture's directory and process ids are recorded for the caller to check
 * once the scenario has failed.
 */
async function returnOrder(injection?: {
  at: "registration" | "change";
  error: Error;
  dir: string;
  pids: number[];
}) {
  const host = await system();
  if (injection !== undefined) injection.dir = host.dir;
  try {
    const workspace = await host.workspace("return-order", ["./ops.js"]);
    const witness = join(workspace, "return-witness");
    await mkdir(witness);
    const entered = join(witness, "entered");
    const release = join(workspace, "return-release");
    const gaveUp = join(workspace, "return-gave-up");
    await Bun.write(
      join(workspace, "ops.js"),
      `
import { existsSync, writeFileSync } from "node:fs";
export default { name: "legacy-return", activate(ctx) {
  ctx.register({ name: "parked", stream: true, deadline: "standard", dependencies: [],
    async invoke() {
      return { [Symbol.asyncIterator]() {
        let first = true;
        return {
          next() {
            if (!first) return new Promise(() => {});
            first = false;
            return Promise.resolve({ done: false, value: 1 });
          },
          return() {
            writeFileSync(${JSON.stringify(entered)}, "", { flag: "wx" });
            // Hold this synchronous return until the test has its terminal and releases it. The
            // limit only ends a run that never does, and records that it gave up.
            const latch = new Int32Array(new SharedArrayBuffer(4));
            const limit = Date.now() + 20000;
            while (!existsSync(${JSON.stringify(release)})) {
              if (Date.now() > limit) {
                writeFileSync(${JSON.stringify(gaveUp)}, "");
                break;
              }
              Atomics.wait(latch, 0, 0, 10);
            }
            return Promise.resolve({ done: true });
          },
        };
      } };
    },
  });
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    // Creation is the signal; checking content after exists() races the writer's write.
    const watcher = watch(witness);
    // Observe errors for the watcher's whole life: an unhandled one would skip the teardown below.
    const marker = Promise.withResolvers<void>();
    const failures: Error[] = [];
    const observed = () => failures[0];
    watcher.once("change", () => {
      marker.resolve();
    });
    watcher.on("error", (error) => {
      failures.push(error);
      marker.resolve();
    });
    if (injection?.at === "registration") watcher.emit("error", injection.error);
    if (injection?.at === "change")
      watcher.once("change", () => {
        watcher.emit("error", injection.error);
      });
    try {
      if (injection !== undefined) {
        const pid = z.object({ pid: z.number() });
        injection.pids.push(
          pid.parse(await host.botlake(["status"])).pid,
          pid.parse(await host.botlake(["lake", "status", "--workspace", workspace])).pid,
        );
      }
      const frames = parseFrames(
        await host.wire(
          requestLine({
            protocol_version: 1,
            request_id: "deadline-before-return",
            operation: "invoke",
            workspace: "return-order",
            payload: { name: "parked", input: null, timeout_ms: 50 },
          }),
        ),
      );
      // State barrier: the terminal arrived while the synchronous return was still held, so it
      // did not wait for that return, whatever the machine's speed or Core's grace.
      expect(await Bun.file(gaveUp).exists()).toBe(false);
      expect(frames).toHaveLength(3);
      expect(frames[0]).toMatchObject({ request_id: "deadline-before-return", stream: true });
      expect(frames[1]).toBe(1);
      expect(frames[2]).toMatchObject({
        request_id: "deadline-before-return",
        done: true,
        success: false,
        error: deadlineFault,
      });
      await Bun.write(release, "");
      // Polling bound: the watcher reports the return's entry after release; 3 s was a CPU guess
      // for a loaded 10x-parallel run, and the limit only ends a run that never enters it.
      await within(marker.promise, 30_000).catch(() => {
        throw new Error("The legacy return was never entered after its release");
      });
      // The marker also resolves on a watcher error, so an observed failure wins: the entered
      // assertion below is only meaningful when the marker came from the real change.
      const early = observed();
      if (early !== undefined) throw early;
      expect(await Bun.file(entered).exists()).toBe(true);
    } finally {
      // Release first so a failed run does not leave the runner held while the fixture closes.
      await Bun.write(release, "");
      watcher.close();
    }
    // Last, so the outcome covers every error the observer saw while the watcher was open.
    const late = observed();
    if (late !== undefined) throw late;
  } finally {
    await host.close();
  }
}

/** Signal 0 probes without delivering; only ESRCH means the process is gone. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

function iterator(value: unknown): AsyncIterator<unknown> {
  if (!isStream(value)) throw new Error("Expected a streaming invocation");
  return value[Symbol.asyncIterator]();
}

function parseFrames(text: string) {
  return text
    .trim()
    .split("\n")
    .map((line) => frame.parse(JSON.parse(line)));
}

async function within<A>(promise: Promise<A>, ms: number): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`No reply within ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

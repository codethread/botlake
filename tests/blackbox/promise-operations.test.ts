import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { defineEvent, Fault, isStream, ManualClock, Runtime, type Extension } from "@botlake/core";
import { defineExtension } from "@botlake/core/promise";
import * as v from "valibot";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { install, requestLine, source, system } from "./fixtures/system.ts";

const reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.json() }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string(), details: z.json() }),
  }),
]);

const neighbors = `
import { defineExtension, defineOp } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { z } from "zod";
export const native = defineExtension({ name: "native", activate(lake) {
  lake.op({ name: "native-parity", description: "Transform input and encode the result", args:["text"],
    input: Schema.Struct({ text: Schema.Trim }), output: Schema.NumberFromString,
    handler: ({ text }) => Effect.succeed(text.length) });
}})();
export const legacy = { name: "legacy", activate(ctx) {
  ctx.register(defineOp({ name:"legacy-parity", input:z.strictObject({text:z.string().trim()}), output:z.number().transform(String),
    cli:{description:"Transform input and validate the result"}, handler:({text}) => text.length }));
}};
`;

const untyped = `
import { defineExtension } from "@botlake/core/promise";
import { z } from "zod";
export default defineExtension({ name: "unchecked-author", activate(lake) {
  lake.op({ name:"discarded-work", description:"An output validator must not discard work",
    input:z.strictObject({}), output:z.object({ ok:z.boolean() }),
    handler:() => ({ ok:true, hidden:Promise.resolve(1) }) });
  lake.op({ name:"parked-return", description:"Park the pull and synchronously hold cleanup",
    input:z.null(), cli:false, stream:true,
    handler: () => ({ [Symbol.asyncIterator]() {
      let first = true;
      const parked = Promise.withResolvers();
      return {
        async next() {
          if (!first) return parked.promise;
          first = false;
          // Exercise a first item that is not instantly ready.
          await Bun.sleep(75);
          return { done:false, value:1 };
        },
        return() {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2150);
          parked.resolve({ done:true });
          return parked.promise;
        },
      };
    } }) });
}})();
`;

const extensionModule = z.object({
  default: z.custom<Extension>(
    (value) => typeof value === "object" && value !== null && "activate" in value,
  ),
});

test("installed Promise operations share the native dispatcher, CLI and schemas with both author APIs", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("promise", []);
    await install(workspace, {
      ...host.packages,
      effect: "4.2.0",
      valibot: "^1.5.0",
      zod: "^4.6.7",
    });
    await Bun.write(
      join(workspace, "promise.ts"),
      Bun.file(join(source, "tests/blackbox/fixtures/promise-extension.ts")),
    );
    await Bun.write(join(workspace, "neighbors.ts"), neighbors);
    await Bun.write(join(workspace, "untyped.js"), untyped);
    await Bun.write(
      join(workspace, ".botlake/lake.ts"),
      `
import { createLake } from "@botlake/core";
import example from "../promise.ts";
import { native, legacy } from "../neighbors.ts";
import untyped from "../untyped.js";
export const lake = createLake({ name: "promise", extensions: [example, native, legacy, untyped] });
`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const wire = async (name: string, input: unknown) =>
      reply.parse(
        JSON.parse(
          await host.wire(
            requestLine({
              protocol_version: 1,
              request_id: name,
              operation: "invoke",
              workspace: "promise",
              payload: { name, input, identity: "  wire-user ", env: { EXAMPLE: "wire-env" } },
            }),
          ),
        ),
      );

    expect(await wire("promise-echo", { text: 123 })).toMatchObject({
      ok: false,
      error: { code: "validation", details: [{ path: ["text"] }] },
    });
    expect(await wire("async-check", { label: "a" })).toMatchObject({
      ok: false,
      error: {
        code: "validation",
        details: [{ path: ["label"], message: "Use at least two letters" }],
      },
    });
    // The valid async command can observe that the invalid echo never entered its handler.
    expect(await host.cli(["--workspace", "promise", "async-check", "  ab "])).toBe("0:ab");
    expect(await wire("promise-echo", { text: " hello " })).toEqual({
      ok: true,
      result: "HELLO!/WIRE-USER/WIRE-ENV",
    });
    expect(await host.cli(["--workspace", "promise", "promise-echo", " Hello "])).toBe(
      "HELLO!/FIXTURE/NONE",
    );
    expect(await wire("promise-echo", { text: "refuse" })).toMatchObject({
      ok: false,
      error: { code: "echo-refusal", details: { text: "refuse" } },
    });
    expect(await wire("promise-echo", { text: "crash" })).toMatchObject({
      ok: false,
      error: { code: "runtime", message: "Unexpected echo error" },
    });
    expect(await host.bl("promise", "schema", ["promise-echo"])).toMatchObject([
      {
        jsonSchema: {
          input: { properties: { text: { type: "string" } } },
          output: { type: "string" },
        },
      },
    ]);
    expect(await host.bl("promise", "schema", ["async-check"])).toMatchObject([
      { jsonSchema: null },
    ]);
    expect(await host.bl("promise", "schema", ["promise-sample"])).toMatchObject([
      {
        jsonSchema: {
          input: {
            anyOf: [
              { properties: { command: { const: "one" }, value: { type: "number" } } },
              { properties: { command: { const: "many" }, bad: { type: "boolean" } } },
            ],
          },
          output: { anyOf: [{ type: "number" }, { type: "integer" }] },
        },
      },
    ]);
    expect(await wire("promise-private", 9)).toEqual({ ok: true, result: 10 });
    expect(await host.bl("promise", "help", ["promise-private"], false)).toContain(
      "Unknown op: promise-private",
    );
    expect(
      await host.cli(["--workspace", "promise", "promise-sample", "one", "--value", "9"]),
    ).toBe(9);
    const payload = { text: " ab " };
    for (const op of ["native-parity", "promise-parity", "legacy-parity"])
      expect(await wire(op, payload)).toEqual({ ok: true, result: "2" });
    expect(await wire("discarded-work", {})).toMatchObject({
      ok: false,
      error: {
        code: "validation",
        message: "output contains an Effect, Promise or stream",
      },
    });
    const streamed = await host.wire(
      requestLine({
        protocol_version: 1,
        request_id: "bad-item",
        operation: "invoke",
        workspace: "promise",
        payload: { name: "promise-sample", input: { command: "many", bad: true } },
      }),
    );
    expect(
      streamed
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    ).toMatchObject([
      { request_id: "bad-item", stream: true },
      1,
      2,
      { request_id: "bad-item", done: true, success: false, error: { code: "validation" } },
    ]);

    const { default: installed } = extensionModule.parse(
      await import(pathToFileURL(join(workspace, "promise.ts")).href),
    );
    const runtime = new Runtime({ database: join(host.dir, "embedded.db") });
    try {
      await runtime.start([installed]);
      expect(await runtime.invoke("async-check", { label: " cd " })).toBe("0:cd");
      const reader = iterate(
        await runtime.invoke("promise-sample", { command: "many", bad: true }),
      );
      expect(await reader.next()).toEqual({ done: false, value: 1 });
      expect(await reader.next()).toEqual({ done: false, value: 2 });
      expect(await rejected(reader.next())).toMatchObject({
        code: "validation",
        message: "output schema validation failed",
      });
      expect(runtime.errors).toEqual([]);
    } finally {
      await runtime.stop();
    }
    const began = performance.now();
    const parked = await host.wire(
      requestLine({
        protocol_version: 1,
        request_id: "parked-return",
        operation: "invoke",
        workspace: "promise",
        payload: { name: "parked-return", input: null, timeout_ms: 500 },
      }),
    );
    expect(performance.now() - began).toBeLessThan(1750);
    expect(
      parked
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    ).toMatchObject([
      { request_id: "parked-return", stream: true },
      1,
      { request_id: "parked-return", done: true, success: false, error: { code: "deadline" } },
    ]);
  } finally {
    await host.close();
  }
}, 30_000);

test("a parked Promise pull keeps its terminal, aborts before return and reports cleanup separately", async () => {
  const clock = new ManualClock(0);
  const runtime = new Runtime({ database: ":memory:", clock });
  const opened = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<IteratorResult<number>>();
  const returned = Promise.withResolvers<unknown>();
  const late = new Error("late next failure");
  const closeError = new Error("foreign close failed");
  let attempts = 0;
  const example = defineExtension({
    name: "parked-promise",
    activate(lake) {
      lake.op({
        name: "parked-promise",
        description: "Hold the next item",
        cli: false,
        input: v.null(),
        stream: true,
        handler(_input, call): AsyncIterable<number> {
          return {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  opened.resolve();
                  return parked.promise;
                },
                return() {
                  attempts++;
                  returned.resolve(call.signal.reason);
                  return Promise.reject(closeError);
                },
              };
            },
          };
        },
      });
    },
  });
  try {
    await runtime.start([example()]);
    const controller = new AbortController();
    const disconnect = new Error("left before second item");
    const reader = iterate(
      await runtime.invoke("parked-promise", null, { signal: controller.signal }),
    );
    const terminal = rejected(reader.next());
    await opened.promise;
    controller.abort(disconnect);
    expect(await terminal).toBe(disconnect);
    expect(await returned.promise).toBe(disconnect);
    expect(attempts).toBe(1);
    // Let the rejection observer run after return signals entry, without settling next().
    await Promise.resolve();
    expect(z.instanceof(Error).parse(runtime.errors[0]).cause).toBe(closeError);
    const limit = performance.now() + 4000;
    while (runtime.errors.length < 2 && performance.now() < limit) await Bun.sleep(10);
    expect(runtime.errors).toHaveLength(2);
    const abandonment = z.instanceof(Error).parse(runtime.errors[1]);
    expect(abandonment.message).toContain("foreign work abandoned");
    expect(abandonment.cause).toBe(disconnect);
    parked.reject(late);
    await Bun.sleep(0);
    expect(z.instanceof(Error).parse(runtime.errors[2]).cause).toBe(late);
    expect(await reader.next()).toMatchObject({ done: true });
  } finally {
    parked.resolve({ done: true, value: undefined });
    await runtime.stop();
  }
}, 6000);

test.each(["disconnect", "shutdown"] as const)(
  "a late Promise stream factory closes its iterator after %s",
  async (reason) => {
    const runtime = new Runtime({ database: ":memory:" });
    const caller = new AbortController();
    const left = new Error("caller left while the factory was waiting");
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const acquired = Promise.withResolvers<void>();
    const returns: unknown[] = [];
    let pulls = 0;
    const example = defineExtension({
      name: "late-factory",
      activate(lake) {
        lake.op({
          name: "late-factory",
          description: "Return a stream asynchronously",
          cli: false,
          input: v.null(),
          stream: true,
          async handler(_input, call): Promise<AsyncIterable<number>> {
            call.signal.addEventListener(
              "abort",
              () => {
                aborted.resolve();
              },
              { once: true },
            );
            entered.resolve();
            await acquired.promise;
            return {
              [Symbol.asyncIterator]() {
                return {
                  async next() {
                    return { done: false, value: ++pulls };
                  },
                  async return() {
                    returns.push(call.signal.reason);
                    return { done: true, value: undefined };
                  },
                };
              },
            };
          },
        });
      },
    });
    try {
      await runtime.start([example()]);
      const terminal = rejected(runtime.invoke("late-factory", null, { signal: caller.signal }));
      await entered.promise;
      if (reason === "disconnect") caller.abort(left);
      const stopping = reason === "shutdown" ? runtime.stop() : undefined;
      const selected = await terminal;
      if (reason === "disconnect") expect(selected).toBe(left);
      else expect(selected).toMatchObject({ code: "drained" });
      await aborted.promise;
      acquired.resolve();
      await (stopping ?? runtime.stop());
      expect(returns).toEqual([selected]);
      expect(pulls).toBe(0);
      expect(runtime.errors).toEqual([]);
    } finally {
      acquired.resolve();
      await runtime.stop();
    }
  },
  6000,
);

test("a Promise failure after published disconnect is reported once before scope revocation", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const caller = new AbortController();
  const left = new Error("caller left on the handler stack");
  const failure = new Error("handler failed after disconnect");
  let wasAborted: boolean | undefined;
  const example = defineExtension({
    name: "late-failure",
    activate(lake) {
      lake.op({
        name: "late-failure",
        description: "Fail after the caller leaves",
        cli: false,
        input: v.null(),
        handler(_input, call) {
          caller.abort(left);
          wasAborted = call.signal.aborted;
          throw failure;
        },
      });
    },
  });
  try {
    await runtime.start([example()]);
    expect(await rejected(runtime.invoke("late-failure", null, { signal: caller.signal }))).toBe(
      left,
    );
    await runtime.stop();
    expect(wasAborted).toBe(false);
    expect(runtime.errors).toHaveLength(1);
    expect(z.instanceof(Error).parse(runtime.errors[0]).cause).toBe(failure);
  } finally {
    await runtime.stop();
  }
});

test("a rejected Promise stream item owns the terminal while return is still parked", async () => {
  const clock = new ManualClock(0);
  let disarmed = false;
  const runtime = new Runtime({
    database: ":memory:",
    clock: {
      now: () => clock.now(),
      arm(at, run) {
        const cancel = clock.arm(at, run);
        return () => {
          if (at === 50) disarmed = true;
          cancel();
        };
      },
    },
  });
  const returning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<IteratorResult<number>>();
  const example = defineExtension({
    name: "failed-item",
    activate(lake) {
      lake.op({
        name: "failed-item",
        description: "Fail output validation before cleanup",
        cli: false,
        input: v.null(),
        output: z.number().int(),
        stream: true,
        handler(): AsyncIterable<number> {
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  return { done: false, value: 1.5 };
                },
                return() {
                  returning.resolve();
                  return release.promise;
                },
              };
            },
          };
        },
      });
    },
  });
  try {
    await runtime.start([example()]);
    const reader = iterate(await runtime.invoke("failed-item", null, { timeoutMs: 50 }));
    const terminal = rejected(reader.next());
    await returning.promise;
    clock.advance(50);
    // The selected validation refusal must be visible without settling return().
    expect(await terminal).toMatchObject({
      code: "validation",
      message: "output schema validation failed",
    });
    expect(disarmed).toBe(true);
    expect(await reader.next()).toMatchObject({ done: true });
    release.resolve({ done: true, value: undefined });
    await runtime.stop();
    expect(runtime.errors).toEqual([]);
  } finally {
    release.resolve({ done: true, value: undefined });
    await runtime.stop();
  }
}, 6000);

test("a Promise validator outlives its deadline without reentering the handler", async () => {
  const clock = new ManualClock(0);
  const runtime = new Runtime({ database: ":memory:", clock });
  const entered = Promise.withResolvers<void>();
  const validator = Promise.withResolvers<boolean>();
  let calls = 0;
  const example = defineExtension({
    name: "slow-validator",
    activate(lake) {
      lake.op({
        name: "slow-validator",
        description: "Park in validation",
        cli: false,
        input: v.pipeAsync(
          v.string(),
          v.checkAsync(() => {
            entered.resolve();
            return validator.promise;
          }),
        ),
        handler: () => ++calls,
      });
    },
  });
  try {
    await runtime.start([example()]);
    const pending = rejected(runtime.invoke("slow-validator", "test", { timeoutMs: 50 }));
    await entered.promise;
    clock.advance(50);
    expect(await pending).toMatchObject({ code: "deadline" });
    validator.resolve(true);
    await runtime.stop();
    expect(calls).toBe(0);
  } finally {
    validator.resolve(false);
    await runtime.stop();
  }
});

test("Promise starts, guarded transactions and ordered observers are owned by the selected lake", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const trace: string[] = [];
  const observerError = new Error("isolated observer failure");
  const changed = defineEvent({
    name: "promise.changed",
    phase: "afterCommit",
    schema: z.string(),
  });
  const legacy: Extension = {
    name: "legacy",
    activate: () => {
      trace.push("legacy activates");
    },
  };
  const example = defineExtension({
    name: "promise-store",
    requires: { legacy },
    activate(lake) {
      trace.push("promise activates");
      lake.event(changed);
      lake.on(changed, async (title) => {
        trace.push(`saw ${title}`);
        if (title === "first") throw observerError;
      });
      lake.guard(() => {
        throw new Fault("guard", "Use the owning extension");
      });
      lake.onStart(
        ({ signal }) => {
          signal.addEventListener(
            "abort",
            () => {
              trace.push("abort");
            },
            { once: true },
          );
          trace.push("start");
        },
        () => {
          trace.push("stop");
        },
      );
      lake.onStopping(() => {
        trace.push("revoke");
      });
      lake.op({
        name: "put",
        description: "Create or roll back an owned node",
        cli: false,
        input: v.string(),
        handler: (title) =>
          lake.write((tx) => {
            tx.graph.add({ title });
            tx.emit(changed, title);
            if (title === "rollback") throw new Fault("rollback", "Roll back the whole write");
            return true;
          }),
      });
      lake.op({
        name: "count",
        description: "Count owned nodes",
        cli: false,
        input: v.null(),
        handler: () => lake.read((tx) => tx.graph.count({})),
      });
    },
  });
  try {
    expect(trace).toEqual([]);
    await runtime.start([example(), legacy]);
    expect(trace).toEqual(["legacy activates", "promise activates", "start"]);
    expect(await runtime.invoke("put", "first")).toBe(true);
    expect(await rejected(runtime.invoke("put", "rollback"))).toMatchObject({ code: "rollback" });
    expect(await runtime.invoke("put", "last")).toBe(true);
    expect(await runtime.invoke("count", null)).toBe(2);
    expect(() => runtime.graph.add({ title: "foreign" })).toThrow("Use the owning extension");
    await runtime.drain();
    expect(trace.slice(3)).toEqual(["saw first", "saw last"]);
    expect(z.instanceof(Error).parse(runtime.errors[0]).cause).toBe(observerError);
  } finally {
    await runtime.stop();
  }
  expect(trace.slice(-3)).toEqual(["revoke", "abort", "stop"]);
});

test("a Promise validator without CLI metadata must opt out or declare a command", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  let started = false;
  const example = defineExtension({
    name: "missing-cli",
    activate(lake) {
      lake.onStart(() => {
        started = true;
      });
      lake.op({
        name: "missing-cli",
        description: "No available CLI schema",
        input: v.string(),
        handler: (value) => value,
      });
    },
  });
  try {
    const error = await rejected(runtime.start([example()]));
    expect(error).toMatchObject({ code: "cli" });
    expect(error.message).toContain("cli: false");
    expect(started).toBe(false);
  } finally {
    await runtime.stop();
  }
});

function iterate(value: unknown): AsyncIterator<unknown> {
  if (!isStream(value)) throw new TypeError("Expected a stream");
  return value[Symbol.asyncIterator]();
}

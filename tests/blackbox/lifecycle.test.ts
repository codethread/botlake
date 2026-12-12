import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineOp, Fault, isStream, ManualClock, Runtime } from "@botlake/core";
import { z } from "zod";

import { stopBudgetMs } from "../../cli/botlake/src/domain/lake/member.ts";
import {
  lifecycleHarness,
  nativeFinalizers,
  nativeUnaryShutdown,
} from "../../packages/core/test/lifecycle-harness.ts";
import { eventually, rejected } from "./assert.ts";
import { requestLine, system } from "./fixtures/system.ts";

const lakes = z.compile(z.array(z.object({ name: z.string() })));
const status = z.compile(z.object({ hostPid: z.number() }));
const worker = z.object({ pid: z.number() });
const frame = z.compile(
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), result: worker }),
    z.object({ ok: z.literal(false) }),
  ]),
);
const workerStatus = z.compile(worker);

test("workers publish readiness after registration and report cleanup failures while preserving sibling workspaces", async () => {
  const host = await system();
  try {
    const healthy = await host.workspace("healthy", ["@botlake/extension-batteries"]);
    await host.botlake(["lake", "start", "--workspace", healthy]);

    const late = await host.workspace("late", ["./extension.ts"]);
    const disposed = join(late, "disposed");
    await Bun.write(
      join(late, "extension.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"late",activate(ctx){ctx.resource({
  start(){ctx.register(defineOp({name:"too-late",input:z.compile(z.object({})),output:z.compile(z.null()),
    dependencies:["missing"],cli:{description:"late"},handler:()=>null}));},
  stop(){return Bun.write(${JSON.stringify(disposed)},"disposed").then(()=>{});}
});}};`,
    );
    expect(await host.botlake(["lake", "start", "--workspace", late], false)).toContain(
      "Registrations are closed",
    );
    expect(await Bun.file(disposed).text()).toBe("disposed");
    expect(lakes.parse(await host.botlake(["lake", "list"]))).toEqual([{ name: "healthy" }]);

    const failing = await host.workspace("failing", ["./extension.ts"]);
    const cleaned = join(failing, "cleaned");
    await Bun.write(
      join(failing, "extension.ts"),
      `export default {name:"cleanup",activate(ctx){
      ctx.resource({start(){},stop(){return Bun.write(${JSON.stringify(cleaned)},"cleaned").then(()=>{});}});
      ctx.resource({start(){},stop(){throw new Error("cleanup-boom");}});
    }};`,
    );
    await host.botlake(["lake", "start", "--workspace", failing]);
    expect(await host.botlake(["lake", "stop", "--workspace", failing], false)).toContain(
      "cleanup-boom",
    );
    expect(await Bun.file(cleaned).text()).toBe("cleaned");
    expect(lakes.parse(await host.botlake(["lake", "list"]))).toEqual([{ name: "healthy" }]);
    expect(await host.bl("healthy", "node", { command: "list" })).toEqual({
      nodes: [],
      total: 0,
      nextOffset: null,
    });
  } finally {
    await host.close();
  }
}, 60000);

test("unexpected member exit replaces only that worker without replaying its interrupted request", async () => {
  const host = await system();
  try {
    for (const name of ["alpha", "beta"]) {
      const path = await host.workspace(name, ["./extension.ts"]);
      await Bun.write(
        join(path, "extension.ts"),
        `import {defineOp} from "@botlake/core";
import {z} from "zod";
const instance=crypto.randomUUID();
export default {name:"probe",activate(ctx){
  ctx.register(defineOp({name:"instance",input:z.compile(z.object({})),output:z.compile(z.string()),cli:{description:"instance"},handler:()=>instance}));
  ctx.register(defineOp({name:"crash",input:z.compile(z.object({})),output:z.compile(z.null()),cli:{description:"crash"},handler(){
    ctx.graph.add({title:"once"});process.exit(23);
  }}));
  ctx.register(defineOp({name:"records",input:z.compile(z.object({})),output:z.compile(z.number()),cli:{description:"records"},handler:()=>ctx.graph.list().length}));
}};`,
      );
      await host.botlake(["lake", "start", "--workspace", path]);
    }

    const alpha = await host.bl("alpha", "instance", {});
    const beta = await host.bl("beta", "instance", {});
    const hostPid = status.parse(await host.botlake(["status"])).hostPid;
    const oldPid = workerStatus.parse(
      await host.botlake(["lake", "status", "--workspace", "alpha"]),
    ).pid;
    expect(await host.bl("alpha", "crash", {}, false)).toContain("response ended");

    // The old publication can still answer status while the supervisor reaps it and probes the
    // lease. Wait for the new PID, without replaying the interrupted operation.
    let ready = false;
    for (let attempt = 0; attempt < 1000; attempt++) {
      const response = frame.parse(
        JSON.parse(
          await host.wire(
            requestLine({
              protocol_version: 1,
              request_id: crypto.randomUUID(),
              operation: "lake-status",
              workspace: "alpha",
            }),
          ),
        ),
      );
      if (response.ok && response.result.pid !== oldPid) {
        ready = true;
        break;
      }
      await Bun.sleep(5);
    }
    expect(ready).toBe(true);
    expect(await host.bl("alpha", "instance", {})).not.toBe(alpha);
    expect(await host.bl("beta", "instance", {})).toBe(beta);
    expect(status.parse(await host.botlake(["status"])).hostPid).toBe(hostPid);
    expect(await host.bl("alpha", "records", {})).toBe(1);
  } finally {
    await host.close();
  }
}, 60000);

test("runtime quiesces all resources before scheduler drain and keeps dependencies alive through cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-quiesce-"));
  const clock = new ManualClock();
  const runtime = new Runtime({ database: join(dir, "lake.sqlite"), clock });
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const order: string[] = [];
  const controller = new AbortController();
  try {
    await runtime.start([
      {
        name: "resource-lifecycle",
        activate(ctx) {
          ctx.scheduler.register("held", async () => {
            started.resolve();
            await release.promise;
            expect(controller.signal.aborted).toBe(true);
            ctx.graph.add({ title: "Drain still owns an open database" });
            order.push("drained");
          });
          ctx.resource({
            start() {
              ctx.scheduler.schedule("held", 0, "held");
            },
            quiesce() {
              order.push("dependency-quiesce");
              controller.abort();
            },
            stop() {
              order.push("dependency-stop");
            },
          });
          ctx.resource({
            start() {},
            quiesce() {
              order.push("consumer-quiesce");
              throw new Error("quiesce failure");
            },
            stop() {
              order.push("consumer-stop");
            },
          });
        },
      },
    ]);
    clock.advance(0);
    await started.promise;
    const stopping = runtime.stop();
    expect(order).toEqual(["consumer-quiesce", "dependency-quiesce"]);
    expect(controller.signal.aborted).toBe(true);
    release.resolve();
    try {
      await stopping;
      throw new Error("Expected quiesce error");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      if (!(error instanceof AggregateError)) throw error;
      expect(error.errors.map(String)).toEqual(["Error: quiesce failure"]);
    }
    expect(order).toEqual([
      "consumer-quiesce",
      "dependency-quiesce",
      "drained",
      "consumer-stop",
      "dependency-stop",
    ]);
    expect(runtime.errors).toEqual([]);
  } finally {
    release.resolve();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a runner reports a stuck wake and resource, stops its neighbours, and redelivers the wake on restart", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("bounded-stop", ["./bounded-stop.ts"]);
    const trace = join(workspace, "shutdown.log");
    await Bun.write(
      join(workspace, "bounded-stop.ts"),
      `import { appendFileSync, existsSync } from "node:fs";
import { defineOp } from "@botlake/core";
import { z } from "zod";
const trace = ${JSON.stringify(trace)};
const note = (text) => appendFileSync(trace, text + "\\n");
const park = () => new Promise(() => {});
const restored = existsSync(trace);
export default { name: "shutdown-probe", activate(ctx) {
  ctx.scheduler.register("shutdown/probe", ({ attempts }) => {
    note("attempt " + attempts);
    if (!restored) return park();
  });
  ctx.resource({
    start() {}, quiesce() { note("provider revoke"); }, stop() { note("provider stop"); }
  });
  ctx.resource({
    start() {}, quiesce() { note("consumer revoke"); }, stop() {
      note("consumer stop");
      if (!restored) return park();
    }
  });
  ctx.register(defineOp({ name: "probe", input: z.boolean(), output: z.unknown(),
    cli: { description: "Inspect shutdown wake" }, handler(arm) {
      if (arm) {
        ctx.scheduler.schedule("shutdown/held", ctx.clock.now(), "shutdown/probe");
        ctx.scheduler.tick();
      }
      return { pending: ctx.scheduler.pending(), history: ctx.scheduler.history() };
    }
  }));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl("bounded-stop", "probe", true)).toMatchObject({
      pending: [{ key: "shutdown/held", attempts: 1 }],
      history: [],
    });
    const began = performance.now();
    const failure = await host.botlake(["lake", "stop", "--workspace", workspace], false);
    expect(failure).toContain("shutdown/held");
    expect(failure).toContain("shutdown-probe resource #2");
    // Product budget: the runner reports its abandoned work inside the host's stop window; a
    // longer wait would end in the host's own "shutdown timed out" instead. The old 5 s bound
    // was a margin guess over the runner's 3 s shutdown, so it is widened to the real promise.
    expect(performance.now() - began).toBeLessThan(stopBudgetMs);
    expect(failure).not.toContain("shutdown timed out");
    expect((await Bun.file(trace).text()).trim().split("\n")).toEqual([
      "attempt 1",
      "consumer revoke",
      "provider revoke",
      "consumer stop",
      "provider stop",
    ]);

    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl("bounded-stop", "probe", false)).toMatchObject({
      pending: [],
      history: [{ key: "shutdown/held", status: "completed" }],
    });
    expect(await Bun.file(trace).text()).toContain("attempt 2\n");
    await host.botlake(["lake", "stop", "--workspace", workspace]);
  } finally {
    await host.close();
  }
}, 60_000);

test("the shared virtual deadlines leave time to attempt every finalizer", async () => {
  const host = lifecycleHarness();
  const stop = Promise.withResolvers<void>();
  try {
    await host.start([
      {
        name: "provider",
        activate(ctx) {
          ctx.resource({
            start() {},
            quiesce() {
              host.order.push("provider revoke");
            },
            stop() {
              host.order.push("provider stop");
              throw new Error("provider cleanup failed");
            },
          });
        },
      },
      {
        name: "consumer",
        requires: ["provider"],
        activate(ctx) {
          for (const index of [1, 2]) {
            ctx.resource({
              start() {},
              quiesce() {
                host.order.push(`consumer ${index} revoke`);
              },
              stop() {
                host.order.push(`consumer ${index} stop`);
                return stop.promise;
              },
            });
          }
        },
      },
    ]);
    const shutdown = rejected(host.stop());
    await host.advance(1_999);
    const revocation = [
      "admission closed",
      "scheduler revoke",
      "consumer 2 revoke",
      "consumer 1 revoke",
      "provider revoke",
      "invocations revoked",
      "scheduler join",
    ];
    expect(host.order).toEqual(revocation);
    await host.advance(1_000);
    expect(host.order).toEqual([...revocation, "wakes fenced", "consumer 2 stop"]);
    await host.advance(1);
    const error = await shutdown;
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors.map(String)).toEqual([
      "Error: Shutdown abandoned wake virtual/held",
      "Error: Shutdown abandoned consumer resource #2",
      "Error: Shutdown abandoned consumer resource #1",
      "Error: provider cleanup failed",
    ]);
    expect(host.order).toEqual([
      ...revocation,
      "wakes fenced",
      "consumer 2 stop",
      "consumer 1 stop",
      "provider stop",
      "store closed",
    ]);
  } finally {
    stop.resolve();
    await host.close();
  }
});

test("partial runner startup reports the initiating failure and an abandoned finalizer", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("bounded-startup", ["./partial.ts"]);
    const trace = join(workspace, "startup-cleanup.log");
    await Bun.write(
      join(workspace, "partial.ts"),
      `import { appendFileSync } from "node:fs";
const note = (text) => appendFileSync(${JSON.stringify(trace)}, text + "\\n");
export default { name: "partial", activate(ctx) {
  ctx.resource({ start() {}, quiesce() { note("provider revoke"); }, stop() { note("provider stop"); } });
  ctx.resource({
    start() { throw new Error("start refused"); },
    quiesce() { note("consumer revoke"); },
    stop() { note("consumer stop"); return new Promise(() => {}); }
  });
}};`,
    );
    const failure = await host.botlake(["lake", "start", "--workspace", workspace], false);
    expect(failure).toContain("start refused");
    expect(failure).toContain("Shutdown abandoned partial resource #2");
    expect((await Bun.file(trace).text()).trim().split("\n")).toEqual([
      "consumer revoke",
      "provider revoke",
      "consumer stop",
      "provider stop",
    ]);
    expect(lakes.parse(await host.botlake(["lake", "list"]))).toEqual([]);
  } finally {
    await host.close();
  }
}, 60_000);

test("late legacy results cannot settle a wake, publish output, or enter the next observer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-late-"));
  const clock = new ManualClock();
  const database = join(dir, "lake.sqlite");
  const runtime = new Runtime({ database, clock });
  const release = Promise.withResolvers<void>();
  const observerEntered = Promise.withResolvers<void>();
  const opEntered = Promise.withResolvers<void>();
  const attempts: number[] = [];
  const observers: string[] = [];
  const publish: string[] = [];
  try {
    await runtime.start([
      {
        name: "late",
        activate(ctx) {
          ctx.scheduler.register("late", async ({ attempts: count }) => {
            attempts.push(count);
            await release.promise;
          });
          ctx.subscribe(async () => {
            observers.push("first");
            observerEntered.resolve();
            await release.promise;
          });
          ctx.subscribe(() => {
            observers.push("second");
          });
          ctx.register(
            defineOp({
              name: "late-op",
              input: z.null(),
              output: z.string(),
              async handler(_input, _ctx, call) {
                opEntered.resolve();
                await release.promise;
                return call.output.text("too late");
              },
            }),
          );
        },
      },
    ]);
    const generation = runtime.scheduler.schedule("late", 0, "late");
    clock.advance(0);
    runtime.graph.add({ title: "committed" });
    const invocation = rejected(
      runtime.invoke("late-op", null, {
        onText: () => {
          publish.push("text");
        },
      }),
    );
    await Promise.all([observerEntered.promise, opEntered.promise]);
    expect(attempts).toEqual([1]);
    const stop = rejected(runtime.stop());
    expect(await invocation).toMatchObject({ code: "drained" });
    const error = await stop;
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors).toHaveLength(3);
    expect(String(error.errors[0])).toContain("Shutdown abandoned wake late");
    expect(String(error.errors[1])).toContain("Shutdown abandoned unary invocation late-op");
    expect(String(error.errors[2])).toBe("Error: Shutdown abandoned store event delivery");
    release.resolve();
    await runtime.drain();
    expect(observers).toEqual(["first"]);
    expect(publish).toEqual([]);
    expect(runtime.errors).toEqual([]);

    const restored = new Runtime({ database, clock });
    try {
      await restored.start([
        {
          name: "late",
          activate(ctx) {
            ctx.scheduler.register("late", ({ attempts: count }) => {
              attempts.push(count);
            });
          },
        },
      ]);
      expect(restored.scheduler.pending()).toMatchObject([{ generation, attempts: 1, at: 1_000 }]);
      expect(restored.scheduler.history()).toEqual([]);
      clock.advance(1_000);
      await restored.drain();
      expect(attempts).toEqual([1, 2]);
      expect(restored.scheduler.pending()).toEqual([]);
      expect(restored.scheduler.history()).toMatchObject([{ generation, status: "completed" }]);
    } finally {
      await restored.stop();
    }
  } finally {
    release.resolve();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);

test(
  "nested native finalizers keep LIFO order and continue at the virtual deadline",
  nativeFinalizers,
  10_000,
);

test("native unary interruption answers before its finalizer settles", nativeUnaryShutdown, 10_000);

test("a legacy stream yields a won item when the caller disconnects in the same turn", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const item = Promise.withResolvers<IteratorResult<string>>();
  const closeEntered = Promise.withResolvers<void>();
  let returned = 0;
  try {
    await runtime.start([
      {
        name: "stream-race",
        activate(ctx) {
          ctx.register({
            name: "stream-race",
            deadline: "unbounded",
            dependencies: [],
            stream: true,
            async invoke() {
              return {
                [Symbol.asyncIterator]() {
                  return {
                    next() {
                      entered.resolve();
                      return item.promise;
                    },
                    async return() {
                      returned++;
                      closeEntered.resolve();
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
    const stream = await runtime.invoke("stream-race", null, { signal: controller.signal });
    if (!isStream(stream)) throw new Error("Expected legacy stream");
    const iterator = stream[Symbol.asyncIterator]();
    const next = iterator.next();
    await entered.promise;
    item.resolve({ done: false, value: "won" });
    queueMicrotask(() => {
      controller.abort(new Fault("cancelled", "Caller disconnected"));
    });
    expect(await next).toEqual({ done: false, value: "won" });
    expect(returned).toBe(0);
    await iterator.return?.();
    await closeEntered.promise;
    expect(returned).toBe(1);
  } finally {
    await runtime.stop();
  }
}, 5000);

test("runner revokes owners before aborting admitted unary work and waits for settlement", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("runner-unary-drain", ["./hold.ts"]);
    const trace = join(workspace, "unary-drain.log");
    await Bun.write(
      join(workspace, "hold.ts"),
      `import { appendFileSync } from "node:fs";
import { defineOp } from "@botlake/core";
import { z } from "zod";
const note = (text) => appendFileSync(${JSON.stringify(trace)}, text + "\\n");
export default { name: "unary-owner", activate(ctx) {
  ctx.resource({ start() {}, quiesce() { note("revoke"); }, stop() { note("stop"); } });
  ctx.register(defineOp({ name: "hold", input: z.null(), output: z.null(),
    cli: { description: "Hold an admitted unary call" }, async handler(_, _ctx, call) {
      await new Promise((resolve) => {
        call.signal.addEventListener("abort", () => {
          note("abort:" + call.signal.reason.code);
          resolve();
        }, { once: true });
        note("entered");
      });
      await Bun.sleep(25);
      note("settled");
      return null;
    }
  }));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const client = host.bl("runner-unary-drain", "hold", null, false);
    await eventually("the handler to enter", () => Bun.file(trace).exists());
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    await client;
    expect((await Bun.file(trace).text()).trim().split("\n")).toEqual([
      "entered",
      "revoke",
      "abort:drained",
      "settled",
      "stop",
    ]);
  } finally {
    await host.close();
  }
}, 60_000);

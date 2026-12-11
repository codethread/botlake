import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ManualClock, Runtime, type Extension } from "@botlake/core";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

function wakes(run: Parameters<Runtime["scheduler"]["register"]>[1]): Extension {
  return {
    name: "wake-probe",
    activate(ctx) {
      ctx.scheduler.register("probe", run);
    },
  };
}

test("only the last scheduled generation survives restart; missing registrations refuse startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-wakes-"));
  const clock = new ManualClock();
  const database = join(dir, "world.db");
  const initial = new Runtime({ database, clock });
  const calls: Array<{ key: string; attempts: number; payload: unknown }> = [];
  const selection = wakes(({ key, attempts, payload }) => {
    calls.push({ key, attempts, payload });
  });
  try {
    await initial.start([selection]);
    const obsolete = initial.scheduler.schedule("work", 5, "probe", { version: 1 });
    const generation = initial.scheduler.schedule("work", 10, "probe", { version: 2 });
    expect(generation).not.toBe(obsolete);
    const cancelled = initial.scheduler.schedule("drop", 1, "probe");
    expect(initial.scheduler.cancel("drop")).toBe(true);
    expect(initial.scheduler.cancel("drop")).toBe(false);
    await initial.stop();
    clock.advance(5);
    expect(calls).toEqual([]);

    const missing = new Runtime({ database, clock });
    try {
      expect(await rejected(missing.start([]))).toMatchObject({
        code: "dependency",
        message: "Unknown persisted wake handler: probe",
      });
    } finally {
      await missing.stop();
    }

    const restored = new Runtime({ database, clock });
    try {
      await restored.start([selection]);
      expect(restored.scheduler.pending()).toEqual([
        { key: "work", at: 10, handler: "probe", payload: { version: 2 }, generation, attempts: 0 },
      ]);
      restored.scheduler.start();
      clock.advance(10);
      restored.scheduler.tick();
      await restored.drain();
      expect(calls).toEqual([{ key: "work", attempts: 1, payload: { version: 2 } }]);
      expect(restored.scheduler.pending()).toEqual([]);
      expect(restored.scheduler.history()).toEqual([
        {
          sequence: 1,
          key: "drop",
          generation: cancelled,
          status: "cancelled",
          at: 0,
          error: null,
        },
        { sequence: 2, key: "work", generation, status: "completed", at: 10, error: null },
      ]);
    } finally {
      await restored.stop();
    }
  } finally {
    await initial.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an outstanding attempt does not redeliver or remove its replacement", async () => {
  const clock = new ManualClock();
  const runtime = new Runtime({ database: ":memory:", clock });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  try {
    await runtime.start([
      wakes(async ({ key, payload, generation, attempts }) => {
        calls.push(generation);
        if (key === "work" && payload === "old") {
          entered.resolve();
          await release.promise;
        }
        if (payload === "new" && attempts === 1) throw new Error("replacement retries");
      }),
    ]);
    const old = runtime.scheduler.schedule("work", 0, "probe", "old");
    clock.advance(0);
    await entered.promise;
    expect(runtime.scheduler.pending()).toMatchObject([{ generation: old, at: 1000, attempts: 1 }]);
    const sibling = runtime.scheduler.schedule("different", 1000, "probe");
    clock.advance(1000);
    expect(calls).toEqual([old, sibling]);
    const current = runtime.scheduler.schedule("work", 1000, "probe", "new");
    clock.advance(1000);
    expect(calls).toEqual([old, sibling, current]);
    release.resolve();
    await runtime.drain();
    expect(runtime.scheduler.pending()).toMatchObject([
      { generation: current, at: 2000, attempts: 1 },
    ]);
    expect(runtime.scheduler.history()).toMatchObject([
      { generation: sibling, status: "completed" },
      { generation: current, status: "failed" },
      { generation: old, status: "completed" },
    ]);
    clock.advance(2000);
    await runtime.drain();
    expect(calls).toEqual([old, sibling, current, current]);
    expect(runtime.scheduler.pending()).toEqual([]);
  } finally {
    release.resolve();
    await runtime.stop();
  }
});

test("a manual tick enters every due handler and arms the next deadline before returning", async () => {
  const clock = new ManualClock();
  const runtime = new Runtime({ database: ":memory:", clock });
  const batchSize = 3_000;
  let entered = 0;
  let nextAt: number | undefined;
  try {
    await runtime.start([
      {
        name: "wake-batch",
        activate(ctx) {
          ctx.scheduler.register("probe", ({ key }) => {
            if (key === "next") nextAt = clock.now();
            else entered++;
          });
          ctx.resource({
            start() {
              ctx.graph.atomic(() => {
                for (let index = 0; index < batchSize; index++)
                  ctx.scheduler.schedule(`batch/${index}`, 10, "probe");
                ctx.scheduler.schedule("next", 20, "probe");
              });
            },
            stop() {},
          });
        },
      },
    ]);
    clock.advance(10);
    const enteredAtFirstTick = entered;
    clock.advance(20);
    const nextEnteredAt = nextAt;
    await runtime.drain();
    expect({ enteredAtFirstTick, nextEnteredAt, pending: runtime.scheduler.pending() }).toEqual({
      enteredAtFirstTick: batchSize,
      nextEnteredAt: 20,
      pending: [],
    });
  } finally {
    await runtime.stop();
  }
}, 60_000);

test("nested ticks request another pass before the outer tick returns", async () => {
  const clock = new ManualClock();
  const runtime = new Runtime({ database: ":memory:", clock });
  const order: string[] = [];
  try {
    await runtime.start([
      wakes(({ key }) => {
        order.push(key);
        if (key === "a") {
          runtime.scheduler.schedule("b", clock.now(), "probe");
          runtime.scheduler.tick();
          runtime.scheduler.tick();
          order.push("nested ticks returned");
        }
      }),
    ]);
    runtime.scheduler.schedule("a", 10, "probe");
    clock.advance(10);
    expect(order).toEqual(["a", "nested ticks returned", "b"]);
    await runtime.drain();
    expect(runtime.scheduler.pending()).toEqual([]);
  } finally {
    await runtime.stop();
  }
});

test("a legacy handler can drain prior deliveries without waiting on itself or later deliveries", async () => {
  const clock = new ManualClock();
  const runtime = new Runtime({ database: ":memory:", clock });
  const releaseFirst = Promise.withResolvers<void>();
  const releaseLast = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await runtime.start([
      wakes(async ({ key }) => {
        if (key === "a") {
          await releaseFirst.promise;
        } else if (key === "b") {
          // The cleanup branch only lets a failing test shut down a deadlocked handler.
          await Promise.race([runtime.scheduler.drain(), cleanup.promise]);
          drained.resolve();
        } else {
          await releaseLast.promise;
        }
      }),
    ]);
    for (const key of ["a", "b", "c"]) runtime.scheduler.schedule(key, 10, "probe");
    clock.advance(10);
    const premature = await Promise.race([
      drained.promise.then(() => true),
      new Promise<boolean>((resolve) => {
        setImmediate(() => {
          resolve(false);
        });
      }),
    ]);
    expect(premature).toBe(false);
    releaseFirst.resolve();
    const watchdogExpired = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => {
        reject(new Error("Handler never returned from its drain"));
      }, 2_000);
    });
    await Promise.race([drained.promise, watchdogExpired]);
    expect(runtime.scheduler.history()).toContainEqual(
      expect.objectContaining({ key: "a", status: "completed" }),
    );
    expect(runtime.scheduler.pending().find(({ key }) => key === "c")?.attempts).toBe(1);
  } finally {
    clearTimeout(watchdog);
    cleanup.resolve();
    releaseFirst.resolve();
    releaseLast.resolve();
    await runtime.stop();
  }
}, 10_000);

test("reported handler failure keeps its keyed retry and does not disable other wakes", async () => {
  const clock = new ManualClock();
  const fatal: Error[] = [];
  const runtime = new Runtime({
    database: ":memory:",
    clock,
    onFatal(error) {
      fatal.push(error);
    },
  });
  const failure = new Error("handler refused");
  const calls: string[] = [];
  try {
    await runtime.start([
      wakes(async ({ key, attempts }) => {
        calls.push(`${key}/${attempts}`);
        if (key === "bad" && attempts === 1) throw failure;
      }),
    ]);
    const generation = runtime.scheduler.schedule("bad", 10, "probe");
    runtime.scheduler.schedule("good", 10, "probe");
    clock.advance(10);
    await runtime.drain();
    expect(calls).toEqual(["bad/1", "good/1"]);
    expect(runtime.errors).toMatchObject([
      { key: "bad", generation, handler: "probe", attempts: 1, cause: failure },
    ]);
    expect(runtime.scheduler.pending()).toMatchObject([
      { key: "bad", generation, at: 1010, attempts: 1 },
    ]);
    expect(runtime.scheduler.history()).toMatchObject([
      { key: "bad", generation, status: "failed", at: 10, error: "Error: handler refused" },
      { key: "good", status: "completed", at: 10, error: null },
    ]);
    clock.advance(1010);
    await runtime.drain();
    expect(calls).toEqual(["bad/1", "good/1", "bad/2"]);
    expect(runtime.scheduler.pending()).toEqual([]);
    expect(runtime.scheduler.history().at(-1)).toMatchObject({
      key: "bad",
      generation,
      status: "completed",
      at: 1010,
      error: null,
    });
    expect(fatal).toEqual([]);
  } finally {
    await runtime.stop();
  }
});

test("driver settlement defect is fatal to the host and the next runner redelivers the persisted attempt", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("wakes", ["./extension.ts"]);
    await Bun.write(
      join(workspace, "extension.ts"),
      `
import { defineOp } from "@botlake/core";
import { z } from "zod";
export default { name: "probe", activate(ctx) {
  ctx.scheduler.register("probe", (wake) => {
    ctx.graph.add({ title: "attempt " + wake.attempts, attributes: { generation: wake.generation } });
  });
  ctx.register(defineOp({ name: "arm", input: z.object({}), output: z.null(),
    cli: { description: "Fail settlement of the first attempt" }, handler() {
      ctx.graph.db.run(\`CREATE TRIGGER break_settlement BEFORE DELETE ON wakes
        WHEN OLD.key = 'probe/held' AND OLD.attempts = 1
        BEGIN SELECT RAISE(ABORT, 'wake settlement broken'); END\`);
      ctx.scheduler.schedule("probe/held", ctx.clock.now(), "probe");
      // The process must exit before it can answer this request.
      return new Promise(() => {});
    }
  }));
  ctx.register(defineOp({ name: "wakes", input: z.object({}), output: z.unknown(),
    cli: { description: "Inspect durable delivery" }, handler: () => ({
      pid: process.pid,
      nodes: ctx.graph.list().map(({ title, attributes }) => ({ title, generation: attributes.generation }))
        .sort((a, b) => a.title.localeCompare(b.title)),
      pending: ctx.scheduler.pending(),
      history: ctx.scheduler.history(),
    })
  }));
}};
`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const state = z.object({
      pid: z.number(),
      nodes: z.array(
        z.object({
          title: z.string(),
          generation: z.string(),
        }),
      ),
      pending: z.array(z.unknown()),
      history: z.array(z.unknown()),
    });
    const before = state.parse(await host.bl("wakes", "wakes", {}));
    expect(before).toMatchObject({ nodes: [], pending: [], history: [] });
    expect(await host.bl("wakes", "arm", {}, false)).toContain("response ended");
    const archive = join(host.home, "lake-crashes");
    let logs: string[] = [];
    // Recovery archives the failed generation before serving the replacement.
    for (let attempt = 0; attempt < 500 && logs.length === 0; attempt++) {
      logs = await readdir(archive).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
      });
      if (logs.length === 0) await Bun.sleep(10);
    }
    expect(logs).toHaveLength(1);
    const [log] = logs;
    if (log === undefined) throw new Error("Missing failed runner log");
    const diagnostic = await Bun.file(join(archive, log)).text();
    expect(diagnostic).toContain("Scheduler driver failed (wake probe/held)");
    expect(diagnostic).toContain("wake settlement broken");

    // Wait for the persisted retry time and the replacement's committed settlement.
    using db = new Database(join(workspace, ".botlake/world.db"), { readonly: true });
    const settled = db.query("SELECT generation FROM wake_history WHERE key = 'probe/held'");
    let row: unknown = null;
    for (let attempt = 0; attempt < 500 && row === null; attempt++) {
      row = settled.get();
      if (row === null) await Bun.sleep(10);
    }
    const { generation } = z.object({ generation: z.string() }).parse(row);
    const after = state.parse(await host.bl("wakes", "wakes", {}));
    expect(after.pid).not.toBe(before.pid);
    expect(after).toMatchObject({
      nodes: [
        { title: "attempt 1", generation },
        { title: "attempt 2", generation },
      ],
      pending: [],
      history: [{ key: "probe/held", generation, status: "completed", error: null }],
    });
  } finally {
    await host.close();
  }
}, 60_000);

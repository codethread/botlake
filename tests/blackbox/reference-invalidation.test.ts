import { expect, test } from "bun:test";

import { Fault, Runtime, type Clock, type Peers } from "@botlake/core";
import { references } from "@botlake/extension-references";

for (const persistent of [false, true]) {
  test(`failed stale marking ${persistent ? "remains visible and retries" : "reconnects"}`, async () => {
    const lakeId = crypto.randomUUID();
    const disconnected = Promise.withResolvers<never>();
    const reached = Promise.withResolvers<void>();
    let watches = 0;
    let statusAtReconnect: string | undefined;
    let failures = 0;
    let armed = false;
    const peers: Peers = {
      async resolve(path) {
        return { path, name: path };
      },
      async call(path, _op, input) {
        if (typeof input !== "object" || input === null || Array.isArray(input))
          throw new TypeError("bad input");
        if (input["command"] === "source") return { lakeId, workspace: path, projections: [] };
        if (!Array.isArray(input["ids"])) throw new TypeError("missing ids");
        return {
          lakeId,
          missing: [],
          nodes: input["ids"].map((id) => ({
            id,
            title: id,
            state: "active",
            revision: 1,
            kind: null,
          })),
        };
      },
      watch(_path, events, signal) {
        const attempt = ++watches;
        if (watches === 2) {
          statusAtReconnect = refs.list().nodes[0]?.reference.status;
          reached.resolve();
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "ready" as const, events };
            if (attempt === 1) await disconnected.promise;
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else
                signal.addEventListener(
                  "abort",
                  () => {
                    resolve();
                  },
                  { once: true },
                );
            });
          },
        };
      },
    };
    const library = references({ reconnectMs: 5 });
    const runtime = new Runtime({ database: ":memory:", peers });
    await runtime.start([library]);
    const refs = library.get(runtime.context);
    runtime.graph.protect((changes) => {
      if (
        armed &&
        changes.some(
          (change) => change.kind === "node" && change.after?.reference?.status === "stale",
        )
      ) {
        failures++;
        if (persistent && failures >= 3) reached.resolve();
        if (persistent || failures === 1) throw new Error("stale write failed");
      }
    });
    try {
      const signal = new AbortController().signal;
      const selected = await refs.follow({ workspace: "owner", nodeId: "node" }, signal);
      armed = true;
      disconnected.reject(new Fault("peer", "disconnected"));
      await reached.promise;
      if (persistent) {
        expect(failures).toBeGreaterThanOrEqual(3);
        expect(watches).toBe(1);
        expect(refs.status().sources[0]).toMatchObject({
          state: "offline",
          error: { code: "reference-invalidation" },
        });
        expect(refs.status().sources[0]?.error?.message).toContain("stale write failed");
      } else {
        expect(failures).toBeGreaterThanOrEqual(1);
        expect(watches).toBeGreaterThan(1);
        expect(statusAtReconnect).toBe("stale");
        await refs.refresh(selected.id, signal);
        expect(refs.status().sources[0]).toMatchObject({ state: "live", error: null });
      }
      expect(refs.list().nodes[0]?.reference.status).toBe("current");
    } finally {
      armed = false;
      await runtime.stop();
    }
  });
}

test("shutdown revokes every source and joins retry and watch after an invalidation failure", async () => {
  const timers = new Map<symbol, { at: number; fire(): void }>();
  const retryArmed = Promise.withResolvers<void>();
  let clockTime = 0;
  let failed = false;
  const clock: Clock = {
    now: () => clockTime,
    arm(at, fire) {
      const id = Symbol("timer");
      timers.set(id, { at, fire });
      if (failed) retryArmed.resolve();
      return () => {
        timers.delete(id);
      };
    },
  };
  const disconnect = Promise.withResolvers<never>();
  const ids = { first: crypto.randomUUID(), second: crypto.randomUUID() };
  const signals = new Map<string, AbortSignal>();
  const ended: string[] = [];
  const peers: Peers = {
    async resolve(path) {
      return { path, name: path };
    },
    async call(path, _op, input) {
      if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new TypeError("bad input");
      const lakeId = path === "first" ? ids.first : ids.second;
      if (input["command"] === "source") return { lakeId, workspace: path, projections: [] };
      if (!Array.isArray(input["ids"])) throw new TypeError("missing ids");
      return {
        lakeId,
        missing: [],
        nodes: input["ids"].map((id) => ({
          id,
          title: id,
          state: "active",
          revision: 1,
          kind: null,
        })),
      };
    },
    watch(path, events, signal) {
      signals.set(path, signal);
      return {
        async *[Symbol.asyncIterator]() {
          try {
            yield { type: "ready" as const, events };
            if (path === "first") await disconnect.promise;
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else
                signal.addEventListener(
                  "abort",
                  () => {
                    resolve();
                  },
                  { once: true },
                );
            });
          } finally {
            ended.push(path);
          }
        },
      };
    },
  };
  const library = references({ reconnectMs: 5 });
  const runtime = new Runtime({ database: ":memory:", peers, clock });
  await runtime.start([library]);
  const refs = library.get(runtime.context);
  const signal = new AbortController().signal;
  await refs.follow({ workspace: "first", nodeId: "one" }, signal);
  await refs.follow({ workspace: "second", nodeId: "two" }, signal);
  let armed = true;
  let secondMarked = false;
  runtime.graph.protect((changes) => {
    if (
      changes.some(
        (change) =>
          change.kind === "node" &&
          change.after?.reference?.lakeId === ids.second &&
          change.after.reference.status === "stale",
      )
    )
      secondMarked = true;
    if (
      armed &&
      changes.some(
        (change) =>
          change.kind === "node" &&
          change.after?.reference?.lakeId === ids.first &&
          change.after.reference.status === "stale",
      )
    ) {
      failed = true;
      throw new Error("persistent stale write refused");
    }
  });
  disconnect.reject(new Fault("peer", "disconnected"));
  await retryArmed.promise;
  expect([...timers.values()].map((timer) => timer.at)).toEqual([5]);
  let shutdownError: unknown;
  try {
    await runtime.stop();
  } catch (error) {
    shutdownError = error;
  }
  expect(shutdownError).toBeInstanceOf(AggregateError);
  if (!(shutdownError instanceof AggregateError)) throw new TypeError("Expected shutdown failure");
  expect(shutdownError.errors).toHaveLength(1);
  const resourceError: unknown = shutdownError.errors[0];
  expect(resourceError).toBeInstanceOf(AggregateError);
  if (!(resourceError instanceof AggregateError))
    throw new TypeError("Expected invalidation failures");
  expect(resourceError.errors).toHaveLength(1);
  expect(String(resourceError.errors[0])).toContain("persistent stale write refused");
  expect(signals.get("first")?.aborted).toBe(true);
  expect(signals.get("second")?.aborted).toBe(true);
  expect(ended.toSorted()).toEqual(["first", "second"]);
  expect(secondMarked).toBe(true);
  expect(timers.size).toBe(0);
  armed = false;
  clockTime = 5;
  for (const [id, timer] of timers) {
    if (timer.at <= clockTime) {
      timers.delete(id);
      timer.fire();
    }
  }
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(timers.size).toBe(0);
});

import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { Fault, isStream, loadWorkspace, Runtime } from "@botlake/core";
import { defineExtension } from "@botlake/core/promise";
import { z } from "zod";

import {
  detachedMethod,
  heldLegacyProjection,
  legacySubscriber,
  ownershipProjection,
  releasedCallbackProbe,
} from "../../packages/core/test/fixtures/projection-ownership.ts";
import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

test("released callback revokes its unjoined native work and fences an uninterruptible write", async () => {
  const lake = new Runtime({ database: ":memory:" });
  try {
    await lake.start([releasedCallbackProbe()]);
    expect(await lake.invoke("released-callback", {})).toEqual({ aborted: true, published: false });
    expect(lake.graph.count()).toBe(0);
  } finally {
    await lake.stop();
  }
});

test("a held embedded R1 iterator cannot call a finalized service", async () => {
  const lake = new Runtime({ database: ":memory:" });
  let hits = 0;
  try {
    await lake.start(
      heldLegacyProjection(() => {
        hits += 1;
      }),
    );
    const result = await lake.invoke("held-legacy", {});
    if (!isStream(result)) throw new Error("Expected a legacy stream");
    const reader = result[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({ done: false, value: 1 });
    await lake.stop();
    expect(await rejected(reader.next())).toMatchObject({ code: "drained" });
    expect(hits).toBe(0);
  } finally {
    await lake.stop();
  }
});

test("a second lake cannot return the owner's projected iterator", async () => {
  const owner = new Runtime({ database: ":memory:" });
  const other = new Runtime({ database: ":memory:" });
  const held = Promise.withResolvers<AsyncIterator<number>>();
  const proceed = Promise.withResolvers<void>();
  let closes = 0;
  const intruder = defineExtension({
    name: "other-reader",
    activate(lake) {
      lake.op({
        name: "foreign-close",
        description: "Try returning the first lake's iterator",
        input: z.strictObject({}),
        async handler() {
          const iterator = await held.promise;
          await iterator.return?.();
          return null;
        },
      });
    },
  });
  try {
    await owner.start(
      ownershipProjection(
        {
          onClose() {
            closes += 1;
          },
        },
        (iterator) => {
          held.resolve(iterator);
          return proceed.promise;
        },
      ),
    );
    await other.start([intruder()]);
    const answer = owner.invoke("owned-stream", {});
    await Promise.race([held.promise, answer]);
    try {
      expect(await rejected(other.invoke("foreign-close", {}))).toMatchObject({
        code: "lifecycle",
      });
      expect(closes).toBe(0);
    } finally {
      proceed.resolve();
      expect(await answer).toBe(2);
      expect(closes).toBe(1);
    }
  } finally {
    proceed.resolve();
    await Promise.all([owner.stop(), other.stop()]);
  }
});

test("async service admission cannot escape a synchronous graph transaction", async () => {
  const lake = new Runtime({ database: ":memory:" });
  let reads = 0;
  try {
    await lake.start(
      ownershipProjection({
        onRead() {
          reads += 1;
        },
      }),
    );
    expect(await rejected(lake.invoke("async-in-transaction", {}))).toMatchObject({
      code: "transaction",
    });
    expect(reads).toBe(0);
    expect(lake.graph.count()).toBe(0);
  } finally {
    await lake.stop();
  }
});

test("a projected refusal answers while its finalizer is parked, and shutdown still joins it", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const refusal = new Fault("projected-refusal", "stream refused");
  let finalized = false;
  try {
    await lake.start(
      ownershipProjection({
        refusal,
        async onClose() {
          closing.resolve();
          await release.promise;
          finalized = true;
          throw new Error("fixture cleanup failed");
        },
      }),
    );
    const answer = rejected(lake.invoke("owned-stream", {}, { timeoutMs: 500 }));
    await closing.promise;
    expect(await answer).toBe(refusal);
    expect(finalized).toBe(false);
    let stopped = false;
    const stop = lake.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(stopped).toBe(false);
    release.resolve();
    await stop;
    expect(finalized).toBe(true);
    expect(
      lake.errors.some(
        (error) =>
          error instanceof Error && error.message.includes("projected stream cleanup failed"),
      ),
    ).toBe(true);
  } finally {
    release.resolve();
    await lake.stop();
  }
});

test("shutdown names abandoned projected stream cleanup", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const refusal = new Fault("projected-refusal", "stream refused");
  try {
    await lake.start(
      ownershipProjection({
        refusal,
        onClose() {
          closing.resolve();
          return release.promise;
        },
      }),
    );
    const answer = rejected(lake.invoke("owned-stream", {}));
    await closing.promise;
    expect(await answer).toBe(refusal);
    const stopped = await rejected(lake.stop());
    expect(stopped).toBeInstanceOf(AggregateError);
    if (stopped instanceof AggregateError)
      expect(stopped.errors.map(String).join("\n")).toContain(
        "Shutdown abandoned projected stream for unary invocation owned-stream",
      );
  } finally {
    release.resolve();
    await lake.stop();
  }
}, 8000);

test("shutdown names an abandoned detached native method without parking its consumer", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const body = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const consumer = Promise.withResolvers<unknown>();
  try {
    await lake.start(
      detachedMethod(
        body.promise,
        body.resolve,
        () => {
          cleanup.resolve();
          return release.promise;
        },
        consumer.resolve,
      ),
    );
    expect(await lake.invoke("detached-method", {})).toBe("returned");
    await cleanup.promise;
    const stopped = rejected(lake.stop());
    const observed = await Promise.race([consumer.promise, stopped]);
    expect(observed).toMatchObject({
      code: "lifecycle",
      message: "The service caller's scope has been released",
    });
    expect(abandonment(await stopped)).toContain(
      "Shutdown abandoned projected method for unary invocation detached-method",
    );
  } finally {
    release.resolve();
    await lake.stop();
  }
}, 8000);

test("a revoked reader gets its reason before a masked projected pull settles", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const pulling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<number>();
  const consumer = Promise.withResolvers<unknown>();
  const abort = new AbortController();
  const reason = new Error("fixture reader disconnected");
  try {
    await lake.start(
      ownershipProjection(
        {
          onPull() {
            pulling.resolve();
            return release.promise;
          },
        },
        async (iterator) => {
          try {
            consumer.resolve(await iterator.next());
          } catch (error) {
            consumer.resolve(error);
            throw error;
          }
        },
      ),
    );
    const invoking = rejected(lake.invoke("owned-stream", {}, { signal: abort.signal }));
    await pulling.promise;
    abort.abort(reason);
    expect(await invoking).toBe(reason);
    const stopped = rejected(lake.stop());
    expect(await Promise.race([consumer.promise, stopped])).toBe(reason);
    expect(abandonment(await stopped)).toContain(
      "Shutdown abandoned projected stream for unary invocation owned-stream",
    );
  } finally {
    release.resolve(2);
    await lake.stop();
  }
}, 8000);

test("a revoked pull cannot publish an item between native settlement and the Promise reply", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const pulling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<number>();
  const reader = Promise.withResolvers<unknown>();
  const abort = new AbortController();
  const reason = new Error("fixture detached between settlement and publication");
  try {
    await lake.start(
      ownershipProjection(
        {
          onPull() {
            pulling.resolve();
            return release.promise;
          },
        },
        async (iterator) => {
          try {
            reader.resolve(await iterator.next());
          } catch (error) {
            reader.resolve(error);
            throw error;
          }
        },
      ),
    );
    const invoking = rejected(lake.invoke("owned-stream", {}, { signal: abort.signal }));
    await pulling.promise;
    release.resolve(11);
    // Advance the pinned Bun microtask queue past the native pull, into the public reply handoff.
    for (let step = 0; step < 4; step++) await Promise.resolve();
    abort.abort(reason);
    expect(await invoking).toBe(reason);
    expect(await reader.promise).toBe(reason);
  } finally {
    release.resolve(2);
    await lake.stop();
  }
});

function abandonment(error: unknown): string {
  if (!(error instanceof AggregateError))
    throw new TypeError("Expected abandoned projection at shutdown", { cause: error });
  return error.errors.map(String).join("\n");
}

test("an R1 after-commit observer gets its own caller and the emitting environment", async () => {
  const lake = new Runtime({ database: ":memory:" });
  const calls: unknown[] = [];
  try {
    await lake.start(
      legacySubscriber((value, env) => {
        calls.push({ value, env });
      }),
    );
    await lake.invoke("projected-notify", {}, { env: { BL_PROJECTION_TEST: "emitter" } });
    await lake.drain();
    expect(calls).toEqual([{ value: 2, env: "emitter" }]);
    expect(lake.errors).toEqual([]);
  } finally {
    await lake.stop();
  }
});

for (const { explicit, selection, name } of [
  { explicit: false, selection: "direct", name: "without source" },
  { explicit: true, selection: "direct", name: "with source" },
  { explicit: true, selection: "wrapper", name: "through a local wrapper" },
  { explicit: true, selection: "subpath", name: "for a subpath-only package" },
]) {
  test(`configured wrong-copy diagnostics name all paths ${name}`, async () => {
    const host = await system();
    try {
      const workspace = await realpath(await host.workspace("copy-origins", []));
      const consumer = join(workspace, "consumer", "index.ts");
      const provider = "@fixture/projection-service";
      const expected = await copyPackage(
        join(workspace, "consumer", "node_modules", provider),
        provider,
        explicit,
      );
      const selected = await copyPackage(
        join(workspace, "node_modules", provider),
        provider,
        explicit,
        selection === "subpath",
      );
      await Bun.write(
        consumer,
        `import { defineExtension } from "@botlake/core";
import { service } from ${JSON.stringify(provider)};
export default defineExtension({ name: "copy-consumer", requires: { service },
  activate() { throw new Error("consumer must not activate"); } })();`,
      );
      const selectedImport = selection === "subpath" ? `${provider}/selected` : provider;
      if (selection !== "direct")
        await Bun.write(
          join(workspace, "selection.ts"),
          `export { default } from ${JSON.stringify(selectedImport)};`,
        );
      await Bun.write(
        join(workspace, ".botlake", "package.json"),
        JSON.stringify({
          botlake: {
            name: "copy-origins",
            extensions: [
              "./consumer/index.ts",
              selection === "direct" ? provider : "./selection.ts",
            ],
          },
        }),
      );
      const { extensions } = await loadWorkspace(workspace);
      const lake = new Runtime({ database: ":memory:", workspace });
      try {
        const failure = await rejected(lake.start(extensions));
        expect(failure).toMatchObject({ code: "dependency" });
        for (const path of [consumer, expected, selected]) expect(failure.message).toContain(path);
      } finally {
        await lake.stop();
      }
    } finally {
      await host.close();
    }
  }, 60_000);
}

async function copyPackage(dir: string, name: string, explicit: boolean, subpathOnly = false) {
  await mkdir(dir, { recursive: true });
  const exports = subpathOnly ? { "./selected": "./service.ts" } : "./index.ts";
  await Bun.write(join(dir, "package.json"), JSON.stringify({ name, exports }));
  if (!subpathOnly)
    await Bun.write(join(dir, "index.ts"), 'export { default, service } from "./service.ts";');
  await Bun.write(
    join(dir, "service.ts"),
    `import { defineExtension } from "@botlake/core";
export const service = defineExtension({ name: "copy-service",
  ${explicit ? "source: import.meta.url," : ""}
  activate() { throw new Error("provider must not activate"); } });
export default service();`,
  );
  return join(dir, subpathOnly ? "service.ts" : "index.ts");
}

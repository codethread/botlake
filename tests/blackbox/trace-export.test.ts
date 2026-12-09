import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import { requestLine, system } from "./fixtures/system.ts";

const inspectReply = z.object({
  ok: z.literal(true),
  result: z.object({
    memory: z.object({ rss: z.number().positive() }),
    tracing: z.object({
      enabled: z.boolean(),
      droppedSpans: z.number().int().nonnegative(),
      failedHttpAttempts: z.number().int().nonnegative(),
      lastFailure: z.object({ category: z.string(), at: z.number().positive() }).nullable(),
    }),
  }),
});

// Structural bound: 64 in-flight + 256 pending, one POST at a time. The RSS tripwire
// also catches retained request bodies and gross heap growth; it cannot prove the queue bound.
const rssHeadroom = 32 * 1024 * 1024;
const exitBudgetMs = 2_000;

test("refused and stalled trace collectors neither block 1,000 real invocations nor prevent stop", async () => {
  const host = await system({ supervisor: "bun", admin: "bun" });
  const pending = Promise.withResolvers<Response>();
  const seen = Promise.withResolvers<void>();
  const hung = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      await request.arrayBuffer();
      seen.resolve();
      return pending.promise;
    },
  });
  const unused = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
  const refusedEndpoint = `http://127.0.0.1:${unused.port}/v1/traces`;
  await unused.stop(true);
  let workspace = "";
  try {
    await host.stopSupervisor();
    workspace = await host.workspace("trace", ["./trace.ts"]);
    await Bun.write(
      join(workspace, "trace.ts"),
      `
      import { defineOp } from "@botlake/core";
      import { z } from "zod";
      export default { name: "trace", activate(ctx) {
        const schema = z.compile(z.number());
        ctx.register(defineOp({ name: "trace-echo", input: schema, output: schema, handler: (n) => n }));
      } };
    `,
    );
    const localRefused = await exercise("local-refused");
    const refused = await exercise("refused", refusedEndpoint, "transport");
    expect(refused.peak).toBeLessThanOrEqual(localRefused.peak + rssHeadroom);
    const localHung = await exercise("local-hung");
    const stalled = await exercise("hung", `http://127.0.0.1:${hung.port}/v1/traces`, "timeout");
    await seen.promise;
    expect(stalled.peak).toBeLessThanOrEqual(localHung.peak + rssHeadroom);
    console.log("trace contract (RSS bytes/stop ms):", {
      localRefused,
      refused,
      localHung,
      stalled,
    });
  } finally {
    pending.resolve(Response.json({}));
    await hung.stop(true);
    await host.close();
  }

  async function exercise(label: string, endpoint?: string, category?: string) {
    const home = join(host.dir, label);
    const daemon = await host.startSupervisor({
      ...host.env,
      BL_HOME: home,
      BL_OTLP_ENDPOINT: endpoint,
    });
    const socket = join(home, "botlake.sock");
    const call = (operation: string, requestId: string, payload: object = {}) =>
      exchange(
        socket,
        requestLine({ protocol_version: 1, request_id: requestId, operation, workspace, payload }),
      );
    let peak = 0;
    const inspect = async () => {
      const snapshot = inspectReply.parse(await call("inspect", "inspect")).result;
      peak = Math.max(peak, snapshot.memory.rss);
      return snapshot.tracing;
    };
    let stopMs = 0;
    try {
      expect(await call("lake-start", "start")).toMatchObject({ ok: true });
      await inspect();
      for (let start = 0; start < 1_000; start += 20) {
        await Promise.all(
          Array.from({ length: 20 }, async (_, offset) => {
            const n = start + offset;
            expect(
              await call("invoke", `echo-${n}`, { name: "trace-echo", input: n }),
            ).toMatchObject({ ok: true, result: n });
          }),
        );
        await inspect();
      }
      let tracing = await inspect();
      if (category !== undefined) {
        // A refused/hung attempt and an overflow report different failures. Do not wait for
        // retries or cooldown in the serving path; allow a background attempt to reach its deadline.
        const waitUntil = performance.now() + 3_000;
        while (tracing.failedHttpAttempts === 0 && performance.now() < waitUntil) {
          await Bun.sleep(20);
          tracing = await inspect();
        }
        expect(tracing.enabled).toBe(true);
        expect(tracing.droppedSpans).toBeGreaterThan(0);
        expect(tracing.failedHttpAttempts).toBeGreaterThan(0);
        expect(tracing.lastFailure).toMatchObject({ category });
      } else {
        expect(tracing).toEqual({
          enabled: false,
          droppedSpans: 0,
          failedHttpAttempts: 0,
          lastFailure: null,
        });
      }
      expect(await call("lake-stop", "stop-lake")).toMatchObject({ ok: true });
      const began = performance.now();
      await daemon.stop();
      stopMs = performance.now() - began;
      expect(stopMs).toBeLessThan(exitBudgetMs);
      return { peak, tracing, stopMs };
    } finally {
      await daemon.stop();
    }
  }
}, 45_000);

function exchange(path: string, line: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection(path, () => {
      socket.write(line);
    });
    socket.setTimeout(5_000, () => {
      socket.destroy(new Error("trace contract request timed out"));
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(new Error("invalid trace contract reply", { cause: error }));
      } finally {
        socket.destroy();
      }
    });
  });
}

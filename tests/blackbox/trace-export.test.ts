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
  const host = await system();
  const pending = Promise.withResolvers<Response>();
  let receivedPost = false;
  const hung = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      await request.arrayBuffer();
      receivedPost = true;
      return pending.promise;
    },
  });
  const unused = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
  const refusedEndpoint = `http://127.0.0.1:${unused.port}/v1/traces`;
  await unused.stop(true);
  let workspace = "";
  try {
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
    // Both collectors are compared against the same tracing-disabled workload.
    const local = await exercise("local");
    const refused = await exercise("refused", { endpoint: refusedEndpoint, category: "transport" });
    expect(refused.peak).toBeLessThanOrEqual(local.peak + rssHeadroom);
    const stalled = await exercise("hung", {
      endpoint: `http://127.0.0.1:${hung.port}/v1/traces`,
      category: "timeout",
    });
    expect(receivedPost, "Stalled collector did not receive a complete trace POST").toBe(true);
    expect(stalled.peak).toBeLessThanOrEqual(local.peak + rssHeadroom);
    console.log("trace contract (RSS bytes/stop ms):", { local, refused, stalled });
  } finally {
    pending.resolve(Response.json({}));
    await hung.stop(true);
    await host.close();
  }

  async function exercise(
    label: string,
    failure?: { endpoint: string; category: "transport" | "timeout" },
  ) {
    const home = failure === undefined ? host.home : join(host.dir, label);
    const daemon =
      failure === undefined
        ? undefined
        : await host.startSupervisor({
            ...host.env,
            BL_HOME: home,
            BL_OTLP_ENDPOINT: failure.endpoint,
          });
    const stop = () => (daemon === undefined ? host.stopSupervisor() : daemon.stop());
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
      if (failure !== undefined) {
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
        expect(tracing.lastFailure).toMatchObject({ category: failure.category });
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
      await stop();
      stopMs = performance.now() - began;
      expect(stopMs).toBeLessThan(exitBudgetMs);
      return { peak, tracing, stopMs };
    } finally {
      await stop();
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

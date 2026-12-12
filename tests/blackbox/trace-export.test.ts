import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import { fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { requestLine, system, type System } from "./fixtures/system.ts";

const inspectReply = z.object({
  ok: z.literal(true),
  result: z.object({
    tracing: z.object({
      enabled: z.boolean(),
      droppedSpans: z.number().int().nonnegative(),
      failedHttpAttempts: z.number().int().nonnegative(),
      lastFailure: z.object({ category: z.string(), at: z.number().positive() }).nullable(),
    }),
  }),
});

const traceBody = z.object({
  resourceSpans: z.array(
    z.object({ scopeSpans: z.array(z.object({ spans: z.array(z.object({ name: z.string() })) })) }),
  ),
});

// Contract: with a stalled or absent collector, 1,000 invocations still complete, the exporter's
// queue is finite (spans overflow and are counted as dropped) and stop stays within budget.
// The exact queue size belongs to Effect's OtlpExporter and is not asserted here.
const exitBudgetMs = 2_000;

test.each(["transport", "timeout"] as const)(
  "trace export %s failure drops overflow spans but neither blocks 1,000 real invocations nor prevents stop",
  async (category) => {
    const host = await system();
    try {
      const workspace = await host.workspace("trace", ["./trace.ts"]);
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
      await healthyControl(host, workspace);
      const pending = Promise.withResolvers<Response>();
      let receivedPost = false;
      const collector = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
          await request.arrayBuffer();
          receivedPost = true;
          return pending.promise;
        },
      });
      const endpoint = `http://127.0.0.1:${collector.port}/v1/traces`;
      if (category === "transport") await collector.stop(true);
      try {
        const home = join(host.dir, category);
        const daemon = await host.startSupervisor(
          fixtureEnv(home, {
            ...host.env,
            BL_OTLP_ENDPOINT: endpoint,
          }),
        );
        const degraded = await exercise(workspace, home, () => daemon.stop(), category);
        if (category === "timeout")
          expect(receivedPost, "Stalled collector did not receive a complete trace POST").toBe(
            true,
          );
        console.log("trace contract (stop ms):", { category, degraded });
      } finally {
        if (category === "timeout") {
          pending.resolve(Response.json({}));
          await collector.stop(true);
        }
      }
    } finally {
      await host.close();
    }
  },
  45_000,
);

/**
 * Same traffic against a healthy collector: invocation spans are delivered and stop succeeds.
 * Failure and drop counters are not asserted: under CPU load a healthy collector can still time
 * out an attempt or overflow the queue, so only positive delivery shows the degraded cases'
 * drops are not vacuous.
 */
async function healthyControl(host: System, workspace: string) {
  let invocationSpans = 0;
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = traceBody.parse(await request.json());
      for (const resource of body.resourceSpans)
        for (const scope of resource.scopeSpans)
          for (const span of scope.spans) if (span.name === "invoke.open") invocationSpans++;
      return Response.json({});
    },
  });
  try {
    const home = join(host.dir, "control");
    const daemon = await host.startSupervisor(
      fixtureEnv(home, {
        ...host.env,
        BL_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}/v1/traces`,
      }),
    );
    const run = await exercise(workspace, home, () => daemon.stop(), "healthy");
    expect(run.tracing.enabled).toBe(true);
    expect(invocationSpans, "Healthy collector received no invocation spans").toBeGreaterThan(0);
  } finally {
    await collector.stop(true);
  }
}

async function exercise(
  workspace: string,
  home: string,
  stop: () => Promise<void>,
  category: "healthy" | "transport" | "timeout",
) {
  const socket = join(home, "botlake.sock");
  const call = (operation: string, requestId: string, payload: object = {}) =>
    exchange(
      socket,
      requestLine({ protocol_version: 1, request_id: requestId, operation, workspace, payload }),
    );
  const inspect = async () => inspectReply.parse(await call("inspect", "inspect")).result.tracing;
  let stopMs = 0;
  try {
    expect(await call("lake-start", "start")).toMatchObject({ ok: true });
    await inspect();
    for (let start = 0; start < 1_000; start += 20) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, offset) => {
          const n = start + offset;
          expect(await call("invoke", `echo-${n}`, { name: "trace-echo", input: n })).toMatchObject(
            { ok: true, result: n },
          );
        }),
      );
      await inspect();
    }
    let tracing = await inspect();
    if (category !== "healthy") {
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
    }
    expect(await call("lake-stop", "stop-lake")).toMatchObject({ ok: true });
    const began = performance.now();
    await stop();
    stopMs = performance.now() - began;
    if (category !== "healthy") expect(stopMs).toBeLessThan(exitBudgetMs);
    return { tracing, stopMs };
  } finally {
    await stop();
  }
}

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

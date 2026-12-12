import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { requestLine, source, system, type System } from "./fixtures/system.ts";
import { connectWire } from "./fixtures/wire-client.ts";

const names = ["a", "b", "legacy-a", "legacy-b"] as const;

test.each(["standalone", "pooled"] as const)(
  "%s publishes sibling stream reasons and runs stopping hooks before finalizers",
  async (mode) => {
    const host = await system();
    const connections: ReturnType<typeof connectWire>[] = [];
    let pool: ReturnType<typeof spawnPool> | undefined;
    try {
      const workspace = await setup(host, mode);
      const open = (path: string, message: unknown) => {
        const connection = connectWire(path, requestLine(message));
        connections.push(connection);
        return connection;
      };
      const poolSocket = join(host.dir, "pool.sock");
      const poolControl = async (action: string) => {
        const [reply] = frames(
          await open(poolSocket, { type: "/control", body: { action, workspace } }).finished,
        );
        expect(reply).toMatchObject({ ok: true });
      };
      if (mode === "pooled") {
        pool = spawnPool(host, poolSocket);
        await fixtureReady(poolSocket);
        await poolControl("start");
      } else {
        await host.botlake(["lake", "start", "--workspace", workspace]);
      }

      const streams = await Promise.all(
        names.map(async (id) => {
          const name = id.startsWith("legacy-") ? "legacy" : "held";
          const call =
            mode === "pooled"
              ? open(poolSocket, {
                  type: "/invoke",
                  body: { workspace, request_id: id, name, input: id },
                })
              : open(join(host.home, "botlake.sock"), {
                  protocol_version: 1,
                  request_id: id,
                  operation: "invoke",
                  workspace,
                  payload: { name, input: id },
                });
          expect(frames(await call.twoLines)).toEqual([
            { protocol_version: 1, request_id: id, stream: true },
            id,
          ]);
          return { id, call };
        }),
      );

      if (mode === "pooled") {
        const unary = open(poolSocket, {
          type: "/invoke",
          body: { workspace, request_id: "legacy-unary", name: "legacy", input: "legacy-unary" },
        });
        await fixtureReady(join(workspace, "unary-entered"));
        await poolControl("stop");
        await unary.finished;
      } else {
        await host.botlake(["lake", "stop", "--workspace", workspace]);
        for (const { id, call } of streams) {
          expect(frames(await call.finished)).toEqual([
            { protocol_version: 1, request_id: id, stream: true },
            id,
            {
              protocol_version: 1,
              request_id: id,
              done: true,
              success: false,
              error: {
                type: "error",
                code: "lake-stopping",
                message: "Lake is stopping",
                details: { workspace, delivery: "uncertain" },
              },
            },
          ]);
        }
      }
      const reasons = frames(await Bun.file(join(workspace, "reasons")).text());
      const ownReasons = ["legacy-a", "legacy-b", ...(mode === "pooled" ? ["legacy-unary"] : [])];
      const precedingHook = reasons.slice(0, ownReasons.length);
      for (const id of ownReasons) expect(precedingHook).toContainEqual([id, "drained"]);
      const siblingReasons = ["shutdown", "shutdown", ...ownReasons.map(() => "drained")];
      expect(reasons[ownReasons.length]).toEqual(["hook", true, ...siblingReasons]);
      expect(reasons).toContainEqual(["a", true, ...siblingReasons]);
      expect(reasons).toContainEqual(["b", true, ...siblingReasons]);
      if (mode === "pooled")
        expect(reasons).toContainEqual(["legacy-unary-finalizer", true, ...siblingReasons]);
    } finally {
      for (const { socket } of connections) socket.destroy();
      if (pool !== undefined) {
        pool.kill("SIGTERM");
        await pool.exited;
      }
      await host.close();
    }
  },
  30_000,
);

test("standalone gives admitted unary leaves of mixed command groups the finish window", async () => {
  const host = await system();
  const connections: ReturnType<typeof connectWire>[] = [];
  try {
    const workspace = await host.workspace("finish-unary", ["./hold.js", "./r1.js"]);
    await Bun.write(
      join(workspace, "hold.js"),
      `
import { writeFileSync } from "node:fs";
import { defineExtension } from "@botlake/core";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
const gate = Deferred.makeUnsafe();
export const hold = (text) => Effect.sync(() => {
  writeFileSync(new URL("./" + text + ".entered", import.meta.url), "entered");
}).pipe(Effect.andThen(Deferred.await(gate)), Effect.as(text));
const unary = {description: "Held unary", input: Schema.Struct({ text: Schema.String }),
  output: Schema.String, args: ["text"], handler: ({text}) => hold(text)};
export default defineExtension({ name: "unary", activate(lake) {
  lake.onStopping(() => Deferred.doneUnsafe(gate, Effect.void));
  lake.op({ name: "plain", ...unary });
  lake.commands({ name: "mixed", description: "Unary and streaming commands", commands: {
    unary,
    stream: { description: "Stream", input: Schema.Struct({}), output: Schema.String, stream: true,
      handler: () => Effect.succeed(Stream.succeed("stream")) },
  }});
}})();`,
    );
    await Bun.write(
      join(workspace, "r1.js"),
      `
import { defineOp } from "@botlake/core";
import * as Effect from "effect/Effect";
import { z } from "zod";
import { hold } from "./hold.js";
export default { name: "r1", activate(ctx) {
  ctx.register(defineOp({ name: "r1-mixed", input: z.string(), output: z.string(), stream: true,
    handler(text) { return Effect.runPromise(hold(text)); },
  }));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const cases = [
      ["plain", { name: "plain", input: { text: "plain" } }],
      ["json", { name: "mixed", input: { command: "unary", text: "json" } }],
      ["argv", { name: "mixed", argv: ["unary", "argv"] }],
      ["r1", { name: "r1-mixed", input: "r1" }],
    ] as const;
    const results = cases.map(([id, payload]) => {
      const connection = connectWire(
        join(host.home, "botlake.sock"),
        requestLine({
          protocol_version: 1,
          request_id: id,
          operation: "invoke",
          workspace,
          payload,
        }),
      );
      connections.push(connection);
      return connection.finished.then((text) => ({ id, reply: frames(text) }));
    });
    await Promise.all(cases.map(([id]) => fixtureReady(join(workspace, `${id}.entered`))));
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    for (const { id, reply } of await Promise.all(results))
      expect(reply).toMatchObject([{ ok: true, result: id }]);
  } finally {
    for (const { socket } of connections) socket.destroy();
    await host.close();
  }
}, 30_000);

test("standalone rejects an R1 stream returned after drain without acquiring its iterator", async () => {
  const host = await system();
  let call: ReturnType<typeof connectWire> | undefined;
  try {
    const workspace = await realpath(await host.workspace("late-r1", ["./gate.js", "./late.js"]));
    await Bun.write(
      join(workspace, "gate.js"),
      `
import { defineExtension } from "@botlake/core";
export const gate = Promise.withResolvers();
export default defineExtension({ name: "gate", activate(lake) {
  lake.onStopping(() => gate.resolve());
}})();`,
    );
    await Bun.write(
      join(workspace, "late.js"),
      `
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { defineOp } from "@botlake/core";
import { z } from "zod";
import { gate } from "./gate.js";
const mark = (name, value) => writeFileSync(new URL("./" + name, import.meta.url), value);
export default { name: "late", activate(ctx) {
  ctx.register(defineOp({ name: "late", input: z.null(), output: z.string(), stream: true,
    async handler(_, _ctx, call) {
      call.signal.addEventListener("abort", () => mark("reason", call.signal.reason.code), { once: true });
      mark("entered", "entered");
      await gate.promise;
      return {
        [Symbol.asyncIterator]() {
          mark("acquired", "acquired");
          return (async function* () {
            yield "too late";
            await delay(60_000, undefined, { signal: call.signal });
          })();
        },
      };
    },
  }));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    call = connectWire(
      join(host.home, "botlake.sock"),
      requestLine({
        protocol_version: 1,
        request_id: "late",
        operation: "invoke",
        workspace,
        payload: { name: "late", input: null },
      }),
    );
    await fixtureReady(join(workspace, "entered"));
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    expect({
      acquired: await Bun.file(join(workspace, "acquired")).exists(),
      reason: await Bun.file(join(workspace, "reason")).text(),
    }).toEqual({ acquired: false, reason: "drained" });
    expect(frames(await call.finished)).toEqual([
      {
        ok: false,
        error: {
          type: "error",
          code: "lake-stopping",
          message: "Lake is stopping",
          details: { workspace, delivery: "uncertain" },
        },
      },
    ]);
  } finally {
    call?.socket.destroy();
    await host.close();
  }
}, 30_000);

function spawnPool(host: System, socket: string) {
  return Bun.spawn(
    [
      process.execPath,
      join(source, "packages/core/src/runtime/host.ts"),
      socket,
      join(host.home, "botlake.sock"),
    ],
    { env: host.env, stdout: "ignore", stderr: "inherit" },
  );
}

async function fixtureReady(path: string) {
  const limit = performance.now() + 5000;
  const file = Bun.file(path);
  while (
    !(await file.stat().then(
      () => true,
      () => false,
    ))
  ) {
    if (performance.now() >= limit) throw new Error(`Fixture did not create ${path}`);
    await Bun.sleep(10);
  }
}

function frames(text: string) {
  return text
    .trim()
    .split("\n")
    .map((line) => z.json().parse(JSON.parse(line)));
}

async function setup(host: System, mode: "pooled" | "standalone") {
  const workspace = await realpath(
    await host.workspace("stream-shutdown", ["./native.js", "./legacy.js"]),
  );
  await Bun.write(
    join(workspace, "state.js"),
    `
import { appendFileSync } from "node:fs";
export const state = { stopping: false, calls: new Map(), signals: new Map() };
export function log(record) {
  appendFileSync(new URL("./reasons", import.meta.url), JSON.stringify(record) + "\\n");
}
export function snapshot(id) {
  const signals = ["legacy-a", "legacy-b", ...(state.signals.has("legacy-unary") ? ["legacy-unary"] : [])];
  log([
    id, state.stopping, state.calls.get("a").reason, state.calls.get("b").reason,
    ...signals.map((key) => state.signals.get(key)?.reason?.code),
  ]);
}`,
  );
  await Bun.write(
    join(workspace, "native.js"),
    `
import { defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { snapshot, state } from "./state.js";
export default defineExtension({ name: "native", activate(lake) {
  lake.onStopping(() => { state.stopping = true; snapshot("hook"); });
  lake.op({ name: "held", description: "Keep a native stream open", input: Schema.String,
    output: Schema.String, cli: false, stream: true, handler(id, call) {
      state.calls.set(id, call);
      return Effect.succeed(Stream.concat(Stream.succeed(id), Stream.never).pipe(
        Stream.ensuring(Effect.sync(() => snapshot(id)))
      ));
    }
  });
}})();`,
  );
  await Bun.write(
    join(workspace, "legacy.js"),
    `
import { defineOp } from "@botlake/core";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { writeFileSync } from "node:fs";
import { log, snapshot, state } from "./state.js";
export default { name: "legacy", activate(ctx) {
  ctx.register(defineOp({ name: "legacy", input: z.string(), output: z.string(), stream: true,
    handler(id, _ctx, call) {
      state.signals.set(id, call.signal);
      call.signal.addEventListener("abort", () => log([id, call.signal.reason?.code]), { once: true });
      if (id === "legacy-unary") {
        writeFileSync(new URL("./unary-entered", import.meta.url), "entered");
        return delay(60_000, id, { signal: call.signal }).finally(() => snapshot("legacy-unary-finalizer"));
      }
      return (async function* () {
        yield id;
        await delay(60_000, undefined, { signal: call.signal });
      })();
    }
  }));
}};`,
  );
  if (mode === "pooled") {
    await Bun.write(
      join(workspace, ".botlake/package.json"),
      JSON.stringify({
        botlake: { name: "stream-shutdown", extensions: ["./native.js", "./legacy.js"] },
      }),
    );
  }
  return workspace;
}

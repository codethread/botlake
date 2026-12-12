import { expect, test } from "bun:test";
import { join } from "node:path";

import { Runtime } from "@botlake/core";
import { defineExtension as definePromiseExtension } from "@botlake/core/promise";
import { z } from "zod";

import {
  asynchronousSettle,
  finalizerAfterStop,
  boundedWork,
  closedWithin,
  interruptedWake,
  nativeCallback,
  oneBackendPerCapability,
  ownedWorkOutlivesCaller,
  politeCallbacksStopQuietly,
  promiseCallback,
  promiseWakeInput,
  silentPeer,
  stoppingRefusesNewWork,
  unprintable,
  unprintableParseFailure,
  validatorFollowsCaller,
  wakeRestart,
} from "../../packages/core/test/fixtures/lake-handle.ts";
import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

test.each(["native", "promise"] as const)(
  "%s wakes check at schedule, survive restart in the other constructor and never retry a bad payload",
  wakeRestart,
);
test("Promise wakes persist the caller's input even if the validator mutates it", promiseWakeInput);
test(
  "stop interrupts a native wake and leaves its generation pending for restart",
  interruptedWake,
);
test.each(unprintable)(
  "a wake parser that throws %s is terminal and never redelivered",
  unprintableParseFailure,
);
test("shutdown closes the Host before a native request finalizer runs", finalizerAfterStop);
test(
  "a settle that returns a promise is refused in both APIs and commits nothing",
  asynchronousSettle,
);
test(
  "ops waiting on callbacks that honour host.signal stop without a report",
  politeCallbacksStopQuietly,
);
test("once the lake starts stopping, onStopping cannot start new work", stoppingRefusesNewWork);
test(
  "native callback runs with neutral Host access and settles under extension authority",
  nativeCallback,
);
test(
  "Promise callback settlement belongs to the lake after the invoking client leaves",
  promiseCallback,
);
test(
  "shutdown interrupts background, tells callbacks through one Host signal and reports late outcomes once",
  boundedWork,
  10_000,
);
test(
  "an async Promise op validator stops its peer wait when the caller leaves",
  validatorFollowsCaller,
  10_000,
);
test(
  "Promise background work keeps its peer wait after the caller leaves",
  ownedWorkOutlivesCaller,
  10_000,
);
test(
  "injected clients serve all three APIs and report failures after shutdown",
  oneBackendPerCapability,
  10_000,
);

test("a disconnected Promise op implicitly cancels its peer and custody waits after an await", async () => {
  const peer = await silentPeer();
  const client = new AbortController();
  const runtime = new Runtime({ database: ":memory:", botlakeSocket: peer.socket });
  const extension = definePromiseExtension({
    name: "promise-peer",
    activate(lake) {
      lake.op({
        name: "wait",
        description: "Hold two transport requests",
        cli: false,
        input: z.null(),
        async handler() {
          await Promise.resolve();
          await Promise.all([
            lake.peers.call("other", "park", {}),
            lake.processes.listOwned("fixture"),
          ]);
          return null;
        },
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = rejected(runtime.invoke("wait", null, { signal: client.signal }));
    const opened = await Promise.all([peer.arrived("invoke"), peer.arrived("process.list-owned")]);
    const closed = closedWithin(opened);
    const reason = new Error("caller left");
    client.abort(reason);
    expect(await reply).toBe(reason);
    await closed;
  } finally {
    client.abort();
    await runtime.stop();
    await peer.close();
  }
}, 10_000);

const nativeTransport = `import { defineExtension, Fault } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
export default defineExtension({ name: "native-transport", activate(lake) {
  lake.op({ name: "native-launch", description: "Use the native transport", cli: false,
    input: Schema.String, handler: (target) => Effect.gen(function* () {
      const route = yield* lake.peers.resolve(target);
      const ready = yield* lake.peers.watch(route.name, ["nodes.changed"]).pipe(Stream.take(1), Stream.runCollect);
      const child = yield* lake.processes.launch({ owner: "handle-fixture", key: "one", command: ["sleep", "1000"] });
      return { route, ready, handle: child.handle };
    }).pipe(Effect.mapError(({code, message, details}) => new Fault(code, message, details))) });
} })();`;

const promiseTransport = `import { defineExtension } from "@botlake/core/promise";
import { z } from "zod";
export default defineExtension({ name: "promise-transport", activate(lake) {
  lake.op({ name: "promise-cancel", description: "Use the Promise transport", cli: false,
    input: z.string(), async handler(handle) {
      const original = await lake.processes.get(handle);
      const ended = await lake.processes.cancel(handle, original.owner, original.key);
      await lake.processes.acknowledge(handle, original.owner, original.key);
      const target = await lake.peers.call("handle-target", "help", []);
      for await (const ready of lake.peers.watch("handle-target", ["nodes.changed"])) {
        return { phase: ended.phase, owner: original.owner, target, ready };
      }
      throw new Error("Peer watch ended before ready");
    } });
} })();`;

test("both installed Lake handles use the same peer and process transport", async () => {
  const host = await system();
  try {
    const target = await host.workspace("handle-target", []);
    const caller = await host.workspace("handle-caller", ["./native.ts", "./promise.ts"]);
    await Bun.write(join(caller, "native.ts"), nativeTransport);
    await Bun.write(join(caller, "promise.ts"), promiseTransport);
    await host.botlake(["lake", "start", "--workspace", target]);
    await host.botlake(["lake", "start", "--workspace", caller]);
    const launched = z
      .object({
        route: z.object({ name: z.string() }),
        ready: z.array(z.unknown()),
        handle: z.string(),
      })
      .parse(await host.bl("handle-caller", "native-launch", "handle-target"));
    expect(launched.route.name).toBe("handle-target");
    expect(launched.ready).toEqual([{ type: "ready", events: ["nodes.changed"] }]);
    const cancelled = z
      .object({
        phase: z.string(),
        owner: z.string(),
        target: z.array(z.object({ name: z.string() })),
        ready: z.object({ type: z.string(), events: z.array(z.string()) }),
      })
      .parse(await host.bl("handle-caller", "promise-cancel", launched.handle));
    expect(cancelled).toMatchObject({
      phase: "terminal",
      owner: "handle-fixture",
      ready: { type: "ready", events: ["nodes.changed"] },
    });
    expect(cancelled.target.map(({ name }) => name)).toContain("events");
  } finally {
    await host.close();
  }
}, 60_000);

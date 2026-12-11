import { afterEach, beforeEach, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { nativeCustody } from "../src/adapters/custody.ts";
import type { NativeCustody } from "../src/adapters/native.ts";
import { Custody } from "../src/ports/custody.ts";
import { fakeCustody, type FakeCustody } from "./fakes/custody.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// A rejection nobody handles means the adapter lost track of an abandoned reply.
const unhandled: unknown[] = [];
const record = (reason: unknown) => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", record);
});
afterEach(() => {
  process.off("unhandledRejection", record);
});

async function flush() {
  for (let i = 0; i < 10; i++) await Effect.runPromise(Effect.yieldNow);
}
const service = (fake: FakeCustody) => Effect.runSync(Effect.provide(Custody, fake.layer));

test("a request relays bytes both ways and carries a refusal as its message", async () => {
  const custody = fakeCustody();
  const port = service(custody);
  const handle = await Effect.runPromise(port.open("/ws"));
  const ok = Effect.runPromise(
    handle.request("process.get", encoder.encode('{"handle":"h"}'), { PATH: "/bin" }),
  );
  const bad = Effect.runPromise(Effect.flip(handle.request("process.nope", new Uint8Array(), {})));
  const [get, nope] = custody.workspace("/ws").requests;
  expect(get?.op).toBe("process.get");
  expect(decoder.decode(get?.payload)).toBe('{"handle":"h"}');
  expect(get?.env).toEqual({ PATH: "/bin" });
  get?.reply(encoder.encode('{"phase":"running"}'));
  nope?.fail("unknown process operation");
  expect(decoder.decode(await ok)).toBe('{"phase":"running"}');
  const error = await bad;
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("unknown process operation");
});

test("interrupting a request abandons its reply and nothing else", async () => {
  const custody = fakeCustody();
  const port = service(custody);
  const handle = await Effect.runPromise(port.open("/ws"));
  const fiber = Effect.runFork(handle.request("process.cancel", encoder.encode("{}"), {}));
  const workspace = custody.workspace("/ws");
  expect(workspace.requests).toHaveLength(1);

  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(fiber)))).toBe(true);
  // Custody finishes its work after the caller left, successfully or not.
  workspace.requests[0]?.fail("late failure");
  await flush();
  expect(workspace.requests[0]?.settled).toBe(true);
  expect(workspace.shutdownCalls).toBe(0);
  expect(unhandled).toEqual([]);

  const next = Effect.runPromise(handle.request("process.get", encoder.encode("{}"), {}));
  workspace.requests[1]?.reply(encoder.encode("{}"));
  expect(decoder.decode(await next)).toBe("{}");
});

test("shutdown is shared: an interrupted caller leaves it running for the next", async () => {
  const custody = fakeCustody();
  const port = service(custody);
  const handle = await Effect.runPromise(port.open("/ws"));
  const workspace = custody.workspace("/ws");
  workspace.holdShutdown = true;

  const first = Effect.runFork(handle.shutdown);
  await Effect.runPromise(Fiber.interrupt(first));
  let finished = false;
  const second = Effect.runPromise(handle.shutdown).then(() => {
    finished = true;
  });
  await flush();
  expect(finished).toBe(false);
  workspace.releaseShutdown();
  await second;
  expect(workspace.shutdownCalls).toBe(2);

  const refused = await Effect.runPromise(
    Effect.flip(handle.request("process.launch", new Uint8Array(), {})),
  );
  expect(refused.message).toBe("custody is shut down");
  // Only launches are refused; records stay readable.
  void Effect.runPromise(handle.request("process.get", new Uint8Array(), {}));
  expect(workspace.requests.at(-1)?.op).toBe("process.get");

  // Every open is a fresh ledger.
  await Effect.runPromise(port.open("/ws"));
  expect(custody.workspaces).toHaveLength(2);
  expect(custody.workspace("/ws")).not.toBe(workspace);
});

test("status calls pass through", async () => {
  const active = [{ owner: "o", key: "k", handle: "h1" }];
  const native: NativeCustody = {
    request: async () => new Uint8Array(),
    activeProcesses: async () => active,
    sealAndListLive: async () => [],
    fault: async () => "ledger poisoned",
    shutdown: async () => {},
  };
  const handle = await Effect.runPromise(
    nativeCustody("/home", () => ({ openCustody: async () => native })).open("/ws"),
  );
  expect(await Effect.runPromise(handle.activeProcesses)).toEqual(active);
  expect(await Effect.runPromise(handle.fault)).toBe("ledger poisoned");
});

test("open fails with the loader's or the addon's message", async () => {
  const load = nativeCustody("/home", () => {
    throw new Error("cannot load botlake-native.node");
  });
  expect((await Effect.runPromise(Effect.flip(load.open("/ws")))).message).toBe(
    "cannot load botlake-native.node",
  );

  const refused = nativeCustody("/home", () => ({
    openCustody: () => Promise.reject(new Error("root is not writable")),
  }));
  expect((await Effect.runPromise(Effect.flip(refused.open("/ws")))).message).toBe(
    "root is not writable",
  );
});

import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { foreignHarness, peerHarness } from "../../packages/core/test/peer-harness.ts";
import { rejected } from "./assert.ts";
import { requestLine, system } from "./fixtures/system.ts";

const events = ["nodes.changed"];
const ready = { done: false as const, value: { type: "ready" as const, events } };

const callerExtension = `import {defineOp} from "@botlake/core";import {z} from "zod";
export default {name:"caller",activate(ctx){ctx.register(defineOp({name:"caller",input:z.object({}),output:z.string().nullable(),handler:(_input,_ctx,request)=>request.identity}));}};`;

test("native and R1 clients see the same published route, custody and ready-before-snapshot watch", async () => {
  const host = await system();
  const abort = new AbortController();
  try {
    const workspace = await host.workspace("target", [
      "@botlake/extension-identity",
      "@botlake/extension-work",
      "./caller.ts",
    ]);
    await Bun.write(join(workspace, "caller.ts"), callerExtension);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const { peers, processes, legacy, run, items } = peerHarness(
      join(host.home, "botlake.sock"),
      workspace,
    );
    expect(await run(peers.resolve("target"))).toEqual({
      name: "target",
      path: await realpath(workspace),
    });
    expect(await run(peers.call("target", "caller", {}))).toBeNull();
    expect(await run(peers.call("target", "caller", {}, { identity: "explicit" }))).toBe(
      "explicit",
    );
    expect(
      await rejected(run(peers.call("target", "caller", {}, { identity: " " }))),
    ).toMatchObject({
      _tag: "PeerFault",
    });

    const child = await run(
      processes.launch({ owner: "test", key: "one", command: ["sleep", "1000"] }),
    );
    expect(await legacy.processes.get(child.handle)).toMatchObject({
      handle: child.handle,
      owner: "test",
    });
    expect(await rejected(run(processes.cancel(child.handle, "other", "one")))).toMatchObject({
      _tag: "PeerFault",
      details: { message: "custody handle belongs to a different owner" },
    });
    expect(await rejected(run(processes.cancel(child.handle, "test", "wrong")))).toMatchObject({
      _tag: "PeerFault",
      code: "custody",
    });
    expect((await run(processes.cancel(child.handle, "test", "one"))).phase).toBe("terminal");
    await run(processes.acknowledge(child.handle, "test", "one"));
    expect(await run(processes.listOwned("test"))).toEqual([]);

    const watched = items(peers.watch("target", events));
    const old = legacy.peers.watch("target", events, abort.signal);
    const native = watched[Symbol.asyncIterator]();
    const compat = old[Symbol.asyncIterator]();
    try {
      expect(await native.next()).toEqual(ready);
      expect(await compat.next()).toEqual(ready);
      const snapshot = await run(peers.call("target", "work", { command: "list" }));
      expect(await legacy.peers.call("target", "work", { command: "list" })).toEqual(snapshot);
      await host.bl("target", "work", {
        command: "create",
        purpose: "implementation",
        title: "observed",
        by: "fixture",
      });
      const event = await native.next();
      if (event.done === true) throw new Error("Native watch closed before the committed event");
      expect(event.value).toMatchObject({ type: "event", event: "nodes.changed" });
      expect(await compat.next()).toEqual(event);
    } finally {
      abort.abort();
      await native.return?.();
      await compat.return?.();
    }
  } finally {
    await host.close();
  }
}, 60_000);

const request = z.object({
  operation: z.string(),
  payload: z.object({ name: z.string().optional() }),
});

test("socket interruption closes stalled and idle reads without replaying an uncertain write", async () => {
  const home = await mkdtemp(join(tmpdir(), "bl-peer-"));
  const path = join(home, "peer.sock");
  const launch = { owner: "test", key: "one", command: ["never-run"] };
  const cancellable = Promise.withResolvers<Socket>();
  const stalled = Promise.withResolvers<Socket>();
  const flooded = Promise.withResolvers<Socket>();
  const sockets = new Set<Socket>();
  const abort = new AbortController();
  let launched = 0;
  let watching = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    socket.on("error", () => {
      socket.destroy();
    });
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const { operation, payload } = request.parse(JSON.parse(buffer.slice(0, end)));
      if (operation === "process.launch") {
        launched++;
        // Admitted the write, but no response arrived.
        socket.destroy();
      } else if (payload.name === "wait") {
        cancellable.resolve(socket);
      } else if (payload.name === "events") {
        socket.write(requestLine({ stream: true }) + requestLine(ready.value));
        if (++watching === 1) stalled.resolve(socket);
        else flooded.resolve(socket);
      }
    });
  });
  try {
    server.listen(path);
    await once(server, "listening");
    const { peers, processes, legacy, run, items } = peerHarness(path, home);
    expect(await rejected(run(processes.launch(launch)))).toMatchObject({
      _tag: "PeerFault",
      code: "transport",
    });

    const unaryAbort = new AbortController();
    const reason = new Error("caller left");
    const result = legacy.peers.call("target", "wait", {}, { signal: unaryAbort.signal });
    const unaryClosed = once(await cancellable.promise, "close");
    unaryAbort.abort(reason);
    expect(await rejected(result)).toBe(reason);
    await unaryClosed;
    expect(
      await rejected(run(peers.call("target", "deadline", {}, { timeoutMs: 20 }))),
    ).toMatchObject({ _tag: "PeerFault", code: "deadline" });

    const nativeSource = items(peers.watch("target", events));
    const native = nativeSource[Symbol.asyncIterator]();
    expect(await native.next()).toEqual(ready);
    const waiting = native.next();
    const stalledClosed = once(await stalled.promise, "close");
    await native.return?.();
    expect((await waiting).done).toBe(true);
    await stalledClosed;

    const legacySource = legacy.peers.watch("target", events, abort.signal);
    const compat = legacySource[Symbol.asyncIterator]();
    expect(await compat.next()).toEqual(ready);
    const flood = await flooded.promise;
    // The peer closes with unread bytes, which can surface as ECONNRESET before close.
    const floodClosed = new Promise<void>((resolve) => {
      flood.once("close", () => {
        resolve();
      });
    });
    const large = requestLine({
      type: "event",
      event: events[0],
      at: 0,
      data: "x".repeat(4 * 1024 * 1024),
    });
    expect(flood.write(large)).toBe(false);
    // No next() is outstanding on the idle consumer.
    abort.abort(reason);
    await floodClosed;
    expect(await rejected(compat.next())).toBe(reason);
    expect(launched).toBe(1);
    expect(watching).toBe(2);
  } finally {
    abort.abort();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

test("a synchronous write failure destroys the acquired Unix connection without replay", async () => {
  const home = await mkdtemp(join(tmpdir(), "bl-write-"));
  const path = join(home, "peer.sock");
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
  });
  const descriptor = Reflect.getOwnPropertyDescriptor(Socket.prototype, "write");
  const write = z
    .custom<Socket["write"]>((value) => typeof value === "function")
    .parse(Reflect.get(Socket.prototype, "write"));
  let acquired: Socket | undefined;
  let attempts = 0;
  function throwOnLaunch(socket: Socket): never {
    acquired = socket;
    attempts++;
    throw new Error("injected write throw");
  }
  try {
    server.listen(path);
    await once(server, "listening");
    Socket.prototype.write = function (
      this: Socket,
      bytes: string | Uint8Array,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ) {
      if (typeof bytes === "string" && bytes.includes('"operation":"process.launch"')) {
        return throwOnLaunch(this);
      }
      return typeof encoding === "string"
        ? write.call(this, bytes, encoding, callback)
        : write.call(this, bytes, undefined, encoding);
    };
    const { processes, run } = peerHarness(path, home);
    const error = await rejected(
      run(processes.launch({ owner: "test", key: "one", command: ["never-run"] })),
    );
    expect(error).toMatchObject({ _tag: "PeerFault", code: "transport" });
    expect(error.message).toContain("injected write throw");
    expect(attempts).toBe(1);
    expect(acquired?.destroyed).toBe(true);
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(Socket.prototype, "write");
    else Object.defineProperty(Socket.prototype, "write", descriptor);
    acquired?.destroy();
    for (const socket of accepted) socket.destroy();
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("a revoked or closed foreign owner refuses method admission before invoking it", async () => {
  const foreign = await foreignHarness(new Error("owner closed"));
  try {
    const closed = await foreign.scope("closed probe");
    const revoked = await foreign.scope("revoked probe");
    await closed.close();
    revoked.revoke();
    try {
      let attempted = false;
      function run(): Promise<number> {
        attempted = true;
        return Promise.resolve(1);
      }
      for (const owner of [closed, revoked]) await rejected(owner.method(run));
      expect(attempted).toBe(false);
    } finally {
      await revoked.close();
    }
  } finally {
    await foreign.dispose();
  }
});

test("revocation reports a settled foreign rejection only if the result was not delivered", async () => {
  const foreign = await foreignHarness(new Error("caller left after rejection settled"));
  const owner = await foreign.scope("pending observation");
  const undelivered = new Error("unobserved rejection");
  const delivered = new Error("observed rejection");
  try {
    const pending = await owner.method(() => Promise.reject(undelivered));
    const observed = await owner.method(() => Promise.reject(delivered));
    expect(await pending.settled()).toMatchObject({ _tag: "Failure" });
    expect(await rejected(observed.result())).toBe(delivered);
    expect(foreign.reports).toEqual([]);

    // Revocation owns the rejection even if nobody observes the job's result.
    const report = { kind: "late-failed", owner: "pending observation", cause: undelivered };
    owner.revoke();
    expect(foreign.reports).toEqual([report]);
    expect(await rejected(pending.result())).not.toBe(undelivered);
    await owner.close();
    expect(foreign.reports).toEqual([report]);
  } finally {
    await owner.close();
    await foreign.dispose();
  }
});

test("foreign terminals, close errors and actual settlement stay separate under a shared grace", async () => {
  const reason = new Error("route retired");
  const closeError = new Error("iterator close failed");
  const foreign = await foreignHarness(reason);
  const watch = await foreign.scope("route watch");
  const probe = await foreign.scope("route probe");
  const parked = Promise.withResolvers<IteratorResult<number>>();
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<number>();
  const methodAborted = Promise.withResolvers<unknown>();
  let heard: unknown;
  try {
    const iterator = await watch.iterator((signal) => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            entered.resolve();
            return parked.promise;
          },
          return() {
            heard = signal.reason;
            return Promise.reject(closeError);
          },
        };
      },
    }));
    const job = await probe.method((signal) => {
      signal.addEventListener(
        "abort",
        () => {
          methodAborted.resolve(signal.reason);
        },
        { once: true },
      );
      return pending.promise;
    });
    const pull = iterator.items.next();
    await entered.promise;
    const closingWatch = watch.close();
    // The pull and close-failed diagnostic arrive with no clock advance and a deaf next().
    expect((await pull).done).toBe(true);
    expect(heard).toBe(reason);
    expect(await iterator.returned()).toMatchObject({ _tag: "Failure" });
    await foreign.firstReport;
    const refusedClose = { kind: "close-failed", owner: "route watch", cause: closeError };
    expect(foreign.reports).toEqual([refusedClose]);

    await foreign.advance(1500);
    const terminal = job.result();
    const closingProbe = probe.close();
    expect(await rejected(terminal)).toBeInstanceOf(Error);
    expect(await methodAborted.promise).toBe(reason);
    await foreign.advance(499);
    expect(foreign.reports).toEqual([refusedClose]);
    await foreign.advance(1);
    await Promise.all([closingWatch, closingProbe]);
    expect(foreign.reports).toHaveLength(3);
    expect(foreign.reports).toContainEqual({
      kind: "abandoned",
      owner: "route watch",
      cause: reason,
    });
    expect(foreign.reports).toContainEqual({
      kind: "abandoned",
      owner: "route probe",
      cause: reason,
    });

    parked.resolve({ done: false, value: 99 });
    pending.resolve(99);
    const [lastRead, returned] = await iterator.settled();
    expect(lastRead).toMatchObject({ _tag: "Success", value: { done: false, value: 99 } });
    expect(returned).toMatchObject({ _tag: "Failure" });
    expect(await job.settled()).toMatchObject({ _tag: "Success", value: 99 });
    expect((await iterator.items.next()).done).toBe(true);
    expect(foreign.reports).toHaveLength(3);
  } finally {
    parked.resolve({ done: true, value: undefined });
    pending.resolve(0);
    await Promise.all([watch.close(), probe.close()]);
    await foreign.dispose();
  }
}, 5_000);

test("closing one foreign owner revokes every job before draining any of them", async () => {
  const reason = new Error("shared owner retired");
  const foreign = await foreignHarness(reason);
  const owner = await foreign.scope("shared route");
  const parked = Promise.withResolvers<IteratorResult<number>>();
  const entered = Promise.withResolvers<void>();
  const oldMethod = Promise.withResolvers<number>();
  const newMethod = Promise.withResolvers<number>();
  const latestAborted = Promise.withResolvers<void>();
  const methodSignals: AbortSignal[] = [];
  let returnedWith: unknown;
  let closing: Promise<void> | undefined;
  let drained = false;
  try {
    const watch = await owner.iterator((signal) => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            entered.resolve();
            return parked.promise;
          },
          return() {
            returnedWith = signal.reason;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    }));
    const pull = watch.items.next();
    await entered.promise;
    await owner.method((signal) => {
      methodSignals.push(signal);
      return oldMethod.promise;
    });
    await owner.method((signal) => {
      methodSignals.push(signal);
      signal.addEventListener(
        "abort",
        () => {
          latestAborted.resolve();
        },
        { once: true },
      );
      return newMethod.promise;
    });
    closing = owner.close().then(() => {
      drained = true;
    });
    await latestAborted.promise;
    await foreign.advance(1);

    const abortStates = methodSignals.map((signal) => signal.aborted);
    const watchRevoked = returnedWith;
    parked.resolve({ done: false, value: 42 });
    expect((await pull).done).toBe(true);
    expect(abortStates).toEqual([true, true]);
    expect(watchRevoked).toBe(reason);
    expect(drained).toBe(false);
    expect(foreign.reports).toEqual([]);
  } finally {
    parked.resolve({ done: true, value: undefined });
    oldMethod.resolve(0);
    newMethod.resolve(0);
    await (closing ?? owner.close());
    await foreign.dispose();
  }
}, 5_000);

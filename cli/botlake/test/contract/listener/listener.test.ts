import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listenUnix } from "../../../src/adapters/listener.ts";
import { invokeFrameLimit, requestLineLimit } from "../../../src/domain/wire/framer.ts";
import { ClientDisconnected, type HandleRequest } from "../../../src/ports/listener.ts";

const idle = { connections: 0, handlers: 0, bufferedBytes: 0 };

async function fixture(handle: HandleRequest, requestDeadlineMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), "listener-"));
  const path = join(dir, "s");
  const errors: unknown[] = [];
  const listener = await listenUnix(
    path,
    handle,
    (error) => {
      errors.push(error);
    },
    requestDeadlineMs,
  );
  return {
    path,
    listener,
    errors,
    async client() {
      const socket = connect(path);
      await once(socket, "connect");
      return socket;
    },
    async [Symbol.asyncDispose]() {
      try {
        await listener.close();
        expect(existsSync(path)).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function text(socket: Socket) {
  socket.setEncoding("utf8");
  let result = "";
  for await (const chunk of socket) result += String(chunk);
  return result;
}

async function until(condition: () => boolean) {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("Timed out waiting for listener state");
    await Bun.sleep(5);
  }
}

test("bind is private, restores umask on success and failure and consumes only one bounded line", async () => {
  // Read the inherited mask in a child, without mutating it in the test process.
  const currentMask = () => Bun.spawnSync(["sh", "-c", "umask"]).stdout.toString().trim();
  const mask = currentMask();
  await using server = await fixture(async (line, reply) => {
    await reply.write(Buffer.from(`${line.length}\n`));
  });
  expect(statSync(server.path).mode & 0o777).toBe(0o600);
  expect(currentMask()).toBe(mask);
  await assert.rejects(
    listenUnix(
      server.path,
      async () => {},
      () => {},
    ),
  );
  expect(currentMask()).toBe(mask);
  const request = async (bytes: Uint8Array) => {
    const client = await server.client();
    client.write(bytes);
    return text(client);
  };
  expect(await request(Buffer.from("abc\r\nignored\n"))).toBe("3\n");
  expect(await request(Buffer.from("\n"))).toBe("0\n");
  const limit = Buffer.alloc(requestLineLimit, 120);
  expect(await request(limit)).toBe("");
  limit[limit.length - 1] = 10;
  expect(await request(limit)).toBe(`${requestLineLimit - 1}\n`);
});

test("an EOF-terminated admin request can receive a delayed answer after read EOF", async () => {
  await using server = await fixture(async (line, reply) => {
    expect(Buffer.from(line).toString()).toBe("status");
    expect(reply.readEOF.aborted).toBe(true);
    await Bun.sleep(50);
    expect(reply.disconnected.aborted).toBe(false);
    await reply.write(Buffer.from("answer\n"));
  });
  const client = await server.client();
  client.end("status");
  expect(await text(client)).toBe("answer\n");
});

test("request deadline is absolute despite progress, and disappears after the line", async () => {
  const continued = Promise.withResolvers<void>();
  const deadlineMs = 1000;
  await using server = await fixture(async (line, reply) => {
    expect(Buffer.from(line).toString()).toBe("request");
    await continued.promise;
    await reply.write(Buffer.from("still here\n"));
  }, deadlineMs);
  const partial = await server.client();
  const admitted = await server.client();
  const start = performance.now();
  partial.write("half");
  admitted.write("request\n");
  const partialDone = text(partial);
  const admittedDone = text(admitted);
  await Bun.sleep(400);
  partial.write("more");
  expect(await partialDone).toBe("");
  // An idle timeout would keep the partial request until 1.4 s.
  const elapsed = performance.now() - start;
  expect(elapsed).toBeGreaterThan(deadlineMs - 30);
  expect(elapsed).toBeLessThan(deadlineMs + 400);
  await Bun.sleep(deadlineMs / 2);
  continued.resolve();
  expect(await admittedDone).toBe("still here\n");
});

test("16 MiB replies stop at one frame until drain; a reset releases the writer and descriptors", async () => {
  const frame = Buffer.alloc(invokeFrameLimit, 120);
  frame[frame.length - 1] = 10;
  const hash = Bun.hash(frame);
  const reset = Promise.withResolvers<void>();
  let completed = 0;
  await using server = await fixture(async (line, reply) => {
    if (Buffer.from(line).toString() === "warm") return;
    try {
      await reply.write(frame);
      completed++;
    } catch (error) {
      expect(error).toBeInstanceOf(ClientDisconnected);
      expect(reply.disconnected.aborted).toBe(true);
      reset.resolve();
    }
  });
  const warm = await server.client();
  warm.write("warm\n");
  await text(warm);
  await until(() => server.listener.inspect().connections === 0 && warm.closed);
  const descriptors = () =>
    readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
  const baseline = descriptors();
  for (const abort of [false, true]) {
    const client = await server.client();
    client.pause();
    client.write("big\n");
    await until(() => server.listener.inspect().bufferedBytes > 0);
    await Bun.sleep(50);
    const stalled = server.listener.inspect();
    expect(stalled.handlers).toBe(1);
    expect(stalled.bufferedBytes).toBeGreaterThan(0);
    expect(stalled.bufferedBytes).toBeLessThanOrEqual(frame.byteLength);
    expect(completed).toBe(abort ? 1 : 0);
    if (abort) {
      client.destroy();
      await reset.promise;
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of client) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected bytes");
        chunks.push(chunk);
      }
      expect(Bun.hash(Buffer.concat(chunks))).toBe(hash);
    }
    await until(() => server.listener.inspect().connections === 0 && client.closed);
    expect(server.listener.inspect()).toEqual(idle);
    expect(descriptors()).toBe(baseline);
  }
});

test("a below-high-water write does not report success when the peer has already closed", async () => {
  const outcome = Promise.withResolvers<unknown>();
  await using server = await fixture(async (_, reply) => {
    try {
      await reply.write(Buffer.from("short\n"));
      outcome.resolve("wrote");
    } catch (error) {
      expect(reply.disconnected.aborted).toBe(true);
      outcome.resolve(error);
    }
  });
  // Queue a request and fully close its descriptor before the listener can process data.
  const result = Bun.spawnSync([
    process.execPath,
    "-e",
    `
    import { connect } from "node:net";
    const socket = connect(process.argv[1]);
    socket.end("status\\n", () => socket.destroy());
  `,
    server.path,
  ]);
  expect(result.exitCode).toBe(0);
  expect(await outcome.promise).toBeInstanceOf(ClientDisconnected);
});

test("shutdown closes partial requests and interrupts a backpressured write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shutdown-"));
  const path = join(dir, "s");
  const errors: unknown[] = [];
  const dispatched: string[] = [];
  const releaseWork = Promise.withResolvers<void>();
  const server = await listenUnix(
    path,
    async (line, reply) => {
      const operation = Buffer.from(line).toString();
      dispatched.push(operation);
      if (operation === "custody") {
        await releaseWork.promise;
        expect(reply.readEOF.aborted).toBe(false);
        expect(reply.disconnected.aborted).toBe(true);
      } else await reply.write(Buffer.alloc(invokeFrameLimit));
    },
    (err) => {
      errors.push(err);
    },
  );
  const partial = connect(path);
  const blocked = connect(path);
  const custody = connect(path);
  try {
    partial.write("incomplete");
    blocked.write("big\n");
    custody.write("custody\n");
    await until(
      () => server.inspect().bufferedBytes > invokeFrameLimit && server.inspect().handlers === 2,
    );
    await server.close();
    await until(() => server.inspect().handlers === 1);
    expect(server.inspect()).toEqual({ ...idle, handlers: 1 });
    releaseWork.resolve();
    await until(() => server.inspect().handlers === 0);
    expect(server.inspect()).toEqual(idle);
    expect(dispatched.toSorted()).toEqual(["big", "custody"]);
    expect(errors).toEqual([]);
    expect(existsSync(path)).toBe(false);
  } finally {
    releaseWork.resolve();
    custody.destroy();
    blocked.destroy();
    partial.destroy();
    rmSync(dir, { force: true, recursive: true });
  }
});

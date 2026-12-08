import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Fiber } from "effect";

import { listenUnix } from "../../../src/adapters/listener.ts";
import { invokeFrameLimit, requestLineLimit } from "../../../src/domain/wire/framer.ts";
import { CallerGone, type HandleRequest } from "../../../src/ports/listener.ts";

const idle = { connections: 0, handlers: 0, bufferedBytes: 0 };

export const cases = {
  "bind is private, restores umask on success and failure, and discards trailing input":
    async () => {
      const currentMask = () => Bun.spawnSync(["sh", "-c", "umask"]).stdout.toString().trim();
      const mask = currentMask();
      let handled = 0;
      await using server = await fixture((line, reply) =>
        Effect.gen(function* () {
          handled++;
          yield* reply.write(Buffer.from(`${line.length}\n`)).pipe(Effect.orDie);
        }),
      );
      assert.equal(statSync(server.path).mode & 0o777, 0o600);
      assert.equal(currentMask(), mask);
      await assert.rejects(
        Effect.runPromise(
          listenUnix(
            server.path,
            () => Effect.void,
            () => {},
          ),
        ),
      );
      assert.equal(currentMask(), mask);
      assert.equal(await request(server.path, Buffer.from("abc\r\nignored\n")), "3\n");
      assert.equal(await request(server.path, Buffer.from("\n")), "0\n");
      const limit = Buffer.alloc(requestLineLimit, 120);
      assert.equal(await request(server.path, limit), "");
      limit[limit.length - 1] = 10;
      assert.equal(await request(server.path, limit), `${requestLineLimit - 1}\n`);
      assert.equal(handled, 3);
    },

  "cancelling a bind before handoff closes the bound socket": async () => {
    const dir = mkdtempSync(join(tmpdir(), "listener-"));
    const path = join(dir, "s");
    try {
      const binding = Effect.runFork(
        listenUnix(
          path,
          () => Effect.void,
          () => {},
        ),
      );
      assert.ok(existsSync(path), "bind has entered the OS before the handoff");
      await Effect.runPromise(Fiber.interrupt(binding));
      assert.ok(!existsSync(path));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  "a read half-close can complete the line and still receive a delayed reply": async () => {
    await using server = await fixture((line, reply) =>
      Effect.gen(function* () {
        assert.equal(Buffer.from(line).toString(), "status");
        yield* reply.readEOF;
        yield* Effect.sleep("50 millis");
        yield* reply.write(Buffer.from("answer\n")).pipe(Effect.orDie);
      }),
    );
    const client = connect(server.path);
    client.end("status");
    assert.equal(await text(client), "answer\n");
  },

  "the default request deadline is absolute and disappears after dispatch": async () => {
    const continued = Promise.withResolvers<void>();
    await using server = await fixture((line, reply) =>
      Effect.gen(function* () {
        assert.equal(Buffer.from(line).toString(), "request");
        yield* Effect.promise(() => continued.promise);
        yield* reply.write(Buffer.from("still here\n")).pipe(Effect.orDie);
      }),
    );
    const partial = connect(server.path);
    await once(partial, "connect");
    const admitted = connect(server.path);
    const start = performance.now();
    partial.write("half");
    admitted.write("request\n");
    const partialDone = text(partial);
    const admittedDone = text(admitted);
    await Bun.sleep(1_500);
    partial.write("more");
    assert.equal(await partialDone, "");
    const elapsed = performance.now() - start;
    assert.ok(elapsed > 9_800 && elapsed < 11_300, `request elapsed ${elapsed} ms`);
    await Bun.sleep(200);
    continued.resolve();
    assert.equal(await admittedDone, "still here\n");
  },

  "a stalled 16 MiB final frame waits for the reader and arrives byte for byte": async () => {
    const frame = Buffer.alloc(invokeFrameLimit, 120);
    frame[frame.length - 1] = 10;
    let completed = false;
    await using server = await fixture((_, reply) =>
      reply.write(frame).pipe(
        Effect.orDie,
        Effect.tap(() =>
          Effect.sync(() => {
            completed = true;
          }),
        ),
      ),
    );
    const client = connect(server.path);
    client.pause();
    client.write("big\n");
    await until(() => server.listener.inspect().bufferedBytes > 0);
    await Bun.sleep(50);
    const stalled = server.listener.inspect();
    assert.equal(stalled.connections, 1);
    assert.equal(stalled.handlers, 1);
    assert.ok(stalled.bufferedBytes > 0 && stalled.bufferedBytes <= frame.byteLength);
    assert.equal(completed, false);
    const chunks: Buffer[] = [];
    for await (const chunk of client) {
      assert.ok(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    }
    assert.ok(Buffer.concat(chunks).equals(frame));
    await until(() => client.closed && server.listener.inspect().connections === 0);
    assert.deepEqual(server.listener.inspect(), idle);
    assert.equal(completed, true);
  },

  "a peer that closes mid-reply ends the handler for any operation": async () => {
    const ops = [
      "status",
      "inspect",
      "lake-start",
      "invoke",
      "lake-install-start",
      "process.launch",
    ];
    const interrupted: string[] = [];
    await using server = await fixture((line, reply) =>
      reply.write(Buffer.alloc(invokeFrameLimit)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            assert.ok(Exit.isFailure(exit));
            interrupted.push(Buffer.from(line).toString());
          }),
        ),
        Effect.ignore,
      ),
    );
    for (const op of ops) {
      const client = connect(server.path);
      client.pause();
      client.write(`${op}\n`);
      await until(() => server.listener.inspect().bufferedBytes > 0);
      client.destroy();
      await until(() => client.closed && server.listener.inspect().connections === 0);
      assert.deepEqual(server.listener.inspect(), idle);
    }
    assert.deepEqual(interrupted, ops);
  },

  "a failed below-high-water write never reports success": async () => {
    const outcome = Promise.withResolvers<unknown>();
    await using server = await fixture((_, reply) =>
      reply.write(Buffer.from("short\n")).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            outcome.resolve("wrote");
          }),
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            outcome.resolve(error);
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            outcome.resolve("interrupted");
          }),
        ),
      ),
    );
    // Fully close the descriptor before the listener processes the queued request.
    const bun = Bun.which("bun");
    if (bun === null) throw new Error("listener contracts require the pinned Bun on PATH");
    const result = Bun.spawnSync([
      bun,
      "-e",
      `
      import { connect } from "node:net";
      const socket = connect(process.argv[1]);
      socket.end("status\\n", () => socket.destroy());
    `,
      server.path,
    ]);
    assert.equal(result.exitCode, 0);
    const observed = await outcome.promise;
    assert.ok(observed === "interrupted" || observed instanceof CallerGone, String(observed));
  },

  "shutdown interrupts stalled writes and does not join uninterruptible custody work": async () => {
    const dispatched: string[] = [];
    const releaseWork = Promise.withResolvers<void>();
    await using server = await fixture((line, reply) =>
      Effect.gen(function* () {
        const operation = Buffer.from(line).toString();
        dispatched.push(operation);
        if (operation === "custody") {
          yield* Effect.promise(() => releaseWork.promise).pipe(Effect.uninterruptible);
          assert.fail("handler resumed after interruption");
        } else yield* reply.write(Buffer.alloc(invokeFrameLimit)).pipe(Effect.ignore);
      }),
    );
    const partial = connect(server.path);
    const blocked = connect(server.path);
    blocked.pause();
    const custody = connect(server.path);
    try {
      partial.write("incomplete");
      blocked.write("big\n");
      custody.write("custody\n");
      await until(
        () =>
          server.listener.inspect().bufferedBytes > invokeFrameLimit &&
          server.listener.inspect().handlers === 2,
      );
      const closing = Effect.runFork(server.close);
      const unlinkedBeforeAwait = !existsSync(server.path);
      await Effect.runPromise(Fiber.join(closing).pipe(Effect.timeout("1 second")));
      assert.equal(unlinkedBeforeAwait, true);
      await until(() => server.listener.inspect().handlers === 1);
      assert.deepEqual(server.listener.inspect(), { ...idle, handlers: 1 });
      releaseWork.resolve();
      await until(() => server.listener.inspect().handlers === 0);
      assert.deepEqual(server.listener.inspect(), idle);
      assert.deepEqual(dispatched.toSorted(), ["big", "custody"]);
    } finally {
      releaseWork.resolve();
      custody.destroy();
      blocked.destroy();
      partial.destroy();
    }
  },

  "3,000 requests leave no open sockets or descriptors behind": async () => {
    await using server = await fixture(() => Effect.void);
    const descriptors = () =>
      readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
    for (let i = 0; i < 2; i++) await request(server.path, Buffer.from("warm\n"));
    await until(() => server.listener.inspect().connections === 0);
    const baseline = descriptors();
    for (let batch = 0; batch < 60; batch++) {
      await Promise.all(
        Array.from({ length: 50 }, async () => {
          const client = connect(server.path);
          client.write("status\n");
          const closed = once(client, "close");
          await text(client);
          await closed;
        }),
      );
    }
    await until(() => server.listener.inspect().connections === 0);
    assert.deepEqual(server.listener.inspect(), idle);
    assert.equal(descriptors(), baseline);
  },
};

async function fixture(handle: HandleRequest) {
  const dir = mkdtempSync(join(tmpdir(), "listener-"));
  const path = join(dir, "s");
  const errors: unknown[] = [];
  const listener = await Effect.runPromise(
    listenUnix(path, handle, (cause) => {
      errors.push(cause);
    }),
  );
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= Effect.runPromise(listener.close));
  return {
    path,
    listener,
    close: Effect.promise(stop),
    async [Symbol.asyncDispose]() {
      try {
        await stop();
        assert.equal(existsSync(path), false);
        assert.deepEqual(errors, []);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function request(path: string, bytes: Uint8Array) {
  const client = connect(path);
  client.write(bytes);
  return text(client);
}

async function text(socket: Socket) {
  socket.setEncoding("utf8");
  let result = "";
  for await (const chunk of socket) result += String(chunk);
  await onceClosed(socket);
  return result;
}

async function onceClosed(socket: Socket) {
  if (!socket.closed) await once(socket, "close");
}

async function until(condition: () => boolean) {
  const deadline = performance.now() + 2_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("Timed out waiting for listener state");
    await Bun.sleep(5);
  }
}

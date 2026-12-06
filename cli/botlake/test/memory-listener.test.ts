import { expect, test } from "bun:test";
import { once } from "node:events";

import { memoryListener } from "../src/adapters/memory-listener.ts";
import { ClientDisconnected } from "../src/ports/listener.ts";

test("memory peer can finish sending, read one frame, then disconnect during the next write", async () => {
  const errors: unknown[] = [];
  const finished = Promise.withResolvers<void>();
  const frame = Uint8Array.of(1, 2, 3);
  const listener = memoryListener(
    async (line, reply) => {
      await once(reply.readEOF, "abort");
      expect(reply.disconnected.aborted).toBe(false);
      await reply.write(line);
      try {
        await reply.write(frame);
      } catch (cause) {
        expect(cause).toBeInstanceOf(ClientDisconnected);
        expect(reply.disconnected.aborted).toBe(true);
        finished.resolve();
      }
    },
    (err) => {
      errors.push(err);
    },
  );
  const client = listener.request(frame);
  client.endInput();
  expect((await client.read()).value).toEqual(frame);
  await Bun.sleep(0);
  expect(listener.inspect()).toEqual({ connections: 1, handlers: 1, bufferedBytes: 3 });
  await listener.close();
  await finished.promise;
  expect(listener.inspect()).toEqual({ connections: 0, handlers: 0, bufferedBytes: 0 });
  expect(errors).toEqual([]);
});

test("EOF can deliver a final in-memory request without cutting off its answer", async () => {
  const listener = memoryListener(
    async (line, reply) => {
      expect(reply.readEOF.aborted).toBe(true);
      expect(reply.disconnected.aborted).toBe(false);
      await reply.write(line);
    },
    (error) => {
      throw error;
    },
  );
  const request = Uint8Array.of(7);
  const client = listener.request(request, "EOF");
  expect((await client.read()).value).toEqual(request);
  expect((await client.read()).done).toBe(true);
  await listener.close();
});

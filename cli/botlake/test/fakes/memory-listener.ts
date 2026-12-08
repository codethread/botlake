import type { ReadableStreamReadResult } from "node:stream/web";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  Listener,
  requestHandlers,
  ClientDisconnected,
  type HandleRequest,
  type BoundListener,
} from "../../src/ports/listener.ts";

interface Client {
  endInput(): void;
  /** Each read releases one backpressured write. */
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  disconnect(): Promise<void>;
}

export function memoryListener() {
  const bound = Promise.withResolvers<ReturnType<typeof bind>>();
  return {
    layer: Layer.succeed(Listener, async (_path, handle, onFailure) => {
      const listener = bind(handle, onFailure);
      bound.resolve(listener);
      return listener;
    }),
    bound: Effect.promise(() => bound.promise),
  };
}

/** Application test seam: inject a framed line, not simulated kernel packets or timers. */
function bind(
  handle: HandleRequest,
  onFailure: (error: unknown) => void,
): BoundListener & {
  request(line: Uint8Array, terminator?: "LF" | "EOF"): Client;
} {
  const clients = new Map<Client, () => number>();
  let closed = false;
  const handlers = requestHandlers(handle, onFailure);
  return {
    request(line, terminator = "LF") {
      if (closed) throw new Error("Listener closed");
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const reader = readable.getReader();
      const eof = new AbortController();
      if (terminator === "EOF") eof.abort();
      const disconnected = new AbortController();
      let writing: Uint8Array | undefined;
      const client: Client = {
        endInput: () => {
          eof.abort();
        },
        read: () => reader.read(),
        async disconnect() {
          disconnected.abort(new ClientDisconnected());
          clients.delete(client);
          await reader.cancel(disconnected.signal.reason);
        },
      };
      clients.set(client, () => writing?.byteLength ?? 0);
      async function dispatch() {
        try {
          await handlers.run(line, {
            readEOF: eof.signal,
            disconnected: disconnected.signal,
            async write(bytes, backpressure) {
              disconnected.signal.throwIfAborted();
              if (writing !== undefined) throw new Error("Concurrent reply writes");
              writing = bytes;
              try {
                backpressure?.(true);
                await writer.write(new Uint8Array(bytes));
              } finally {
                writing = undefined;
                backpressure?.(false);
              }
            },
          });
        } finally {
          if (!disconnected.signal.aborted) {
            await writer.close();
            disconnected.abort(new ClientDisconnected());
            clients.delete(client);
          }
        }
      }
      void dispatch();
      return client;
    },
    inspect() {
      let bufferedBytes = 0;
      for (const buffered of clients.values()) bufferedBytes += buffered();
      return { connections: clients.size, handlers: handlers.active, bufferedBytes };
    },
    async close() {
      closed = true;
      await Promise.all(Array.from(clients.keys(), (client) => client.disconnect()));
    },
  };
}

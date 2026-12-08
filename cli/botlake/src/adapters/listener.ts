import { once } from "node:events";
import { createServer, type Socket } from "node:net";

import * as Layer from "effect/Layer";

import { lineFramer, requestLineLimit, type LineFramer } from "../domain/wire/framer.ts";
import {
  ClientDisconnected,
  Listener,
  requestHandlers,
  type HandleRequest,
  type Listen,
  type Reply,
} from "../ports/listener.ts";

interface Connection {
  disconnect(cause?: unknown): void;
  buffered(): number;
  closed: Promise<void>;
}

function accept(socket: Socket, run: HandleRequest, requestDeadlineMs: number): Connection {
  const closed = Promise.withResolvers<void>();
  const eof = new AbortController();
  const disconnected = new AbortController();
  let framer: LineFramer | undefined = lineFramer(requestLineLimit);
  let failWrite: ((error: Error) => void) | undefined;
  const timer = setTimeout(disconnect, requestDeadlineMs);
  function markDisconnected(cause?: unknown) {
    // Bun can emit `end` for a local destroy. Never treat our own teardown as peer EOF.
    framer = undefined;
    const error = new ClientDisconnected(cause);
    failWrite?.(error);
    disconnected.abort(error);
  }
  function disconnect(cause?: unknown) {
    markDisconnected(cause);
    socket.destroy();
  }
  const reply: Reply = {
    readEOF: eof.signal,
    disconnected: disconnected.signal,
    async write(bytes, backpressure) {
      disconnected.signal.throwIfAborted();
      if (failWrite !== undefined) throw new Error("Concurrent reply writes");
      let backpressured = false as boolean;
      try {
        // A true return only means below the high-water mark: even a short write can fail.
        const flushed = new Promise<void>((resolve, reject) => {
          failWrite = reject;
          backpressured = !socket.write(bytes, (error) => {
            if (error !== null && error !== undefined) reject(error);
            else resolve();
          });
        });
        if (backpressured) {
          backpressure?.(true);
          await Promise.all([flushed, once(socket, "drain", { signal: disconnected.signal })]);
        } else await flushed;
      } catch (error) {
        disconnect(error);
        throw new ClientDisconnected(error);
      } finally {
        failWrite = undefined;
        if (backpressured) backpressure?.(false);
      }
    },
  };

  async function dispatch(line: Uint8Array) {
    clearTimeout(timer);
    framer = undefined;
    try {
      await run(line, reply);
    } finally {
      // Do not leave a read descriptor behind if the client keeps its write half open.
      if (!socket.destroyed)
        socket.end(() => {
          disconnect();
        });
    }
  }
  socket.on("data", (chunk: Buffer) => {
    // Consume but do not frame later input, even in the same packet.
    if (framer === undefined) return;
    const newline = chunk.indexOf(10);
    const { lines, error } = framer.push(newline < 0 ? chunk : chunk.subarray(0, newline + 1));
    if (error !== undefined) disconnect();
    else if (lines[0] !== undefined) void dispatch(lines[0]);
  });
  socket.on("end", () => {
    if (disconnected.signal.aborted) return;
    eof.abort();
    if (framer === undefined) return;
    const line = framer.end().lines[0];
    if (line !== undefined) void dispatch(line);
    else disconnect();
  });
  socket.on("error", disconnect);
  socket.once("close", () => {
    clearTimeout(timer);
    markDisconnected();
    closed.resolve();
  });
  return {
    disconnect,
    buffered: () => (framer?.buffered ?? 0) + socket.writableLength,
    closed: closed.promise,
  };
}

/**
 * Bind synchronously inside the umask window. In particular, never await with the mask set. A
 * connection must deliver its request line within `requestDeadlineMs` of being accepted.
 */
export async function listenUnix(
  path: Parameters<Listen>[0],
  handle: Parameters<Listen>[1],
  onFailure: Parameters<Listen>[2],
  requestDeadlineMs = 10_000,
): ReturnType<Listen> {
  const connections = new Set<Connection>();
  const handlers = requestHandlers(handle, onFailure);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const connection = accept(socket, handlers.run, requestDeadlineMs);
    connections.add(connection);
    socket.once("close", () => {
      connections.delete(connection);
    });
  });
  const previous = process.umask(0o177);
  try {
    server.listen({ path });
  } finally {
    process.umask(previous);
  }
  await once(server, "listening");
  server.on("error", onFailure);

  return {
    inspect() {
      let bufferedBytes = 0;
      for (const connection of connections) bufferedBytes += connection.buffered();
      return { connections: connections.size, handlers: handlers.active, bufferedBytes };
    },
    async close() {
      const stopped = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) reject(error);
          else resolve();
        });
      });
      const finished = [stopped];
      for (const connection of connections) {
        finished.push(connection.closed);
        connection.disconnect();
      }
      await Promise.all(finished);
    },
  };
}

export const unixListenerLayer = Layer.succeed(Listener, listenUnix);

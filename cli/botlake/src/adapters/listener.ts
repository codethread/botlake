import { once } from "node:events";
import { createServer, type Socket } from "node:net";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { lineFramer, requestLineLimit, type LineFramer } from "../domain/wire/framer.ts";
import {
  CallerGone,
  Listener,
  type BoundListener,
  type Listen,
  type Reply,
} from "../ports/listener.ts";
import { IoError } from "./io.ts";

interface Connection {
  disconnect(): void;
  buffered(): number;
  closed: Promise<void>;
}

/** Bind synchronously inside the umask window; never await with the mask set. */
export const listenUnix = Effect.fn("listener.bind")(function* (
  path: Parameters<Listen>[0],
  handle: Parameters<Listen>[1],
  onFailure: Parameters<Listen>[2],
  requestDeadlineMs: number = 10_000,
) {
  const run = Effect.runCallbackWith(yield* Effect.context());
  const connections = new Set<Connection>();
  let handlers = 0;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const connection = accept(
      socket,
      (line, reply, finish) => {
        handlers++;
        return run(
          Effect.suspend(() => handle(line, reply)),
          {
            onExit(exit) {
              handlers--;
              finish(exit);
              if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
                onFailure(exit.cause);
            },
          },
        );
      },
      requestDeadlineMs,
    );
    connections.add(connection);
    socket.once("close", () => {
      connections.delete(connection);
    });
  });
  const close = Effect.promise(async () => {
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
  });
  yield* Effect.tryPromise({
    try: async (signal) => {
      const previous = process.umask(0o177);
      try {
        server.listen({ path });
      } finally {
        process.umask(previous);
      }
      await once(server, "listening", { signal });
    },
    catch: (cause) => new IoError(cause),
  }).pipe(Effect.onInterrupt(() => Effect.suspend(() => (server.listening ? close : Effect.void))));
  server.on("error", (error) => {
    onFailure(Cause.die(error));
  });

  return {
    inspect() {
      let bufferedBytes = 0;
      for (const connection of connections) bufferedBytes += connection.buffered();
      return { connections: connections.size, handlers, bufferedBytes };
    },
    close,
  } satisfies BoundListener;
});

export const unixListenerLayer = Layer.succeed(Listener, listenUnix);

function accept(
  socket: Socket,
  run: (line: Uint8Array, reply: Reply, finish: (exit: Exit.Exit<void>) => void) => () => void,
  requestDeadlineMs: number,
): Connection {
  const closed = Promise.withResolvers<void>();
  const eof = Deferred.makeUnsafe<void>();
  let disconnected = false;
  let framer: LineFramer | undefined = lineFramer(requestLineLimit);
  let writing = false;
  let interrupt: (() => void) | undefined;
  const timer = setTimeout(disconnect, requestDeadlineMs);

  function markDisconnected() {
    if (disconnected) return;
    disconnected = true;
    // Bun can emit `end` for a local destroy. Never admit a line on our own teardown.
    framer = undefined;
    interrupt?.();
  }

  function disconnect() {
    markDisconnected();
    socket.destroy();
  }

  const write: Reply["write"] = Effect.fnUntraced(function* (bytes, backpressure) {
    if (writing) throw new Error("Concurrent reply writes");
    writing = true;
    let flushed = false;
    let blocked = false;
    const onDrain = () => {
      blocked = false;
      if (flushed) done(Effect.void);
    };
    let done: (result: Effect.Effect<void, CallerGone>) => void;
    let backpressured = false;
    yield* Effect.callback<void, CallerGone>((resume) => {
      done = resume;
      // Below the high-water mark a write can still fail. Wait for its callback too.
      try {
        blocked = !socket.write(bytes, (cause) => {
          if (cause !== undefined && cause !== null) {
            done(Effect.fail(new CallerGone({ cause })));
            return;
          }
          flushed = true;
          if (!blocked) done(Effect.void);
        });
      } catch (cause) {
        resume(Effect.fail(new CallerGone({ cause })));
        return;
      }
      if (blocked) {
        backpressured = true;
        socket.once("drain", onDrain);
        backpressure?.(true);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          socket.off("drain", onDrain);
          writing = false;
          if (backpressured) backpressure?.(false);
        }),
      ),
    );
  });

  const reply: Reply = {
    readEOF: Deferred.await(eof),
    hasReadEOF: () => Deferred.isDoneUnsafe(eof),
    bufferedBytes: () => socket.writableLength,
    write,
  };

  function dispatch(line: Uint8Array) {
    clearTimeout(timer);
    framer = undefined;
    interrupt = run(line, reply, (exit) => {
      if (Exit.isFailure(exit) || disconnected) disconnect();
      // Do not leave a descriptor behind if the client keeps its write half open.
      else socket.end(disconnect);
    });
  }

  socket.on("data", (chunk: Buffer) => {
    // Consume but do not frame later input, even in the same packet.
    if (framer === undefined) return;
    const newline = chunk.indexOf(10);
    const { lines, error } = framer.push(newline < 0 ? chunk : chunk.subarray(0, newline + 1));
    if (error !== undefined) disconnect();
    else if (lines[0] !== undefined) dispatch(lines[0]);
  });
  socket.on("end", () => {
    if (disconnected) return;
    Deferred.doneUnsafe(eof, Effect.void);
    if (framer === undefined) return;
    const line = framer.end().lines[0];
    if (line !== undefined) dispatch(line);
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
    buffered: () => (framer?.buffered ?? 0) + reply.bufferedBytes(),
    closed: closed.promise,
  };
}

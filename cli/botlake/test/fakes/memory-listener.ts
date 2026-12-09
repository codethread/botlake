import type { ReadableStreamReadResult } from "node:stream/web";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { CallerGone, Listener, type Listen, type BoundListener } from "../../src/ports/listener.ts";

interface Client {
  endInput(): void;
  /** Each read releases one backpressured write. */
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  disconnect(): Promise<void>;
}

export function memoryListener() {
  const bound = Promise.withResolvers<ReturnType<typeof bind>>();
  return {
    layer: Layer.succeed(Listener, (_path, handle, onFailure) =>
      Effect.gen(function* () {
        const listener = bind(handle, onFailure, Effect.runCallbackWith(yield* Effect.context()));
        bound.resolve(listener);
        return listener;
      }),
    ),
    bound: Effect.promise(() => bound.promise),
  };
}

/** Application test seam: inject a framed line, not simulated kernel packets or timers. */
function bind(
  handle: Parameters<Listen>[1],
  onFailure: Parameters<Listen>[2],
  run: typeof Effect.runCallback,
): BoundListener & {
  request(line: Uint8Array, terminator?: "LF" | "EOF"): Client;
} {
  const clients = new Map<Client, () => number>();
  let closed = false;
  let handlers = 0;
  return {
    request(line, terminator = "LF") {
      if (closed) throw new Error("Listener closed");
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const reader = readable.getReader();
      const eof = Deferred.makeUnsafe<void>();
      const endInput = () => {
        Deferred.doneUnsafe(eof, Effect.void);
      };
      if (terminator === "EOF") endInput();
      let writing = 0;
      const client: Client = {
        endInput,
        read: () => reader.read(),
        async disconnect() {
          clients.delete(client);
          interrupt();
          await reader.cancel();
        },
      };
      clients.set(client, () => writing);
      handlers++;
      const interrupt = run(
        handle(line, {
          readEOF: Deferred.await(eof),
          hasReadEOF: () => Deferred.isDoneUnsafe(eof),
          bufferedBytes: () => writing,
          write: (bytes, backpressure) =>
            Effect.tryPromise({
              try: () => {
                if (writing > 0) throw new Error("Concurrent reply writes");
                writing = bytes.byteLength;
                backpressure?.(true);
                return writer.write(new Uint8Array(bytes));
              },
              catch: (cause) => new CallerGone({ cause }),
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  writing = 0;
                  backpressure?.(false);
                }),
              ),
            ),
        }),
        {
          onExit(exit) {
            handlers--;
            if (clients.delete(client)) {
              if (Exit.isSuccess(exit)) void writer.close();
              else void writer.abort(exit.cause);
            }
            if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) onFailure(exit.cause);
          },
        },
      );
      return client;
    },
    inspect() {
      let bufferedBytes = 0;
      for (const buffered of clients.values()) bufferedBytes += buffered();
      return { connections: clients.size, handlers, bufferedBytes };
    },
    close: Effect.promise(async () => {
      closed = true;
      await Promise.all(Array.from(clients.keys(), (client) => client.disconnect()));
    }),
  };
}

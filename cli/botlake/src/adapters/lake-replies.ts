import { closeSync } from "node:fs";
import { connect } from "node:net";

import { Cause, Deferred, Effect, Latch, Pull, Stream } from "effect";

import { lakeReplyLineLimit, lineFramer } from "../domain/wire/framer.ts";
import { decodeLakeReply } from "../domain/wire/lake.ts";
import { IoError, io } from "./io.ts";

/** Keep fd 3 paused: a pull takes one read, then consumes its lines before reading again. */
export const lakeReplies = Effect.fn("lakeHost.replies")(function* (fd: number) {
  const socket = yield* Effect.acquireRelease(
    io(() => {
      try {
        // @ts-expect-error Bun accepts an already-connected socket fd here (contract-tested).
        return connect({ fd });
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    }),
    (connection) =>
      Effect.sync(() => {
        connection.destroy();
      }),
  );
  const terminal = Deferred.makeUnsafe<string>();
  let phase = "spawned";
  const finish = (reason: string) => {
    if (Deferred.isDoneUnsafe(terminal)) return;
    phase = reason;
    Deferred.doneUnsafe(terminal, Effect.succeed(reason));
  };
  let ended = false;
  let failure: IoError | undefined;
  const changed = Latch.makeUnsafe(false);
  const notify = () => {
    changed.openUnsafe();
  };
  socket.on("readable", notify);
  socket.once("end", () => {
    ended = true;
    notify();
  });
  socket.on("error", (error) => {
    failure ??= new IoError(error);
    notify();
  });
  socket.once("close", () => {
    if (!ended) failure ??= new IoError("lake reply channel closed before EOF");
    notify();
  });
  // NodeSocket.fromDuplex can discard still-readable bytes when the socket reports an error.
  // Read those bytes before surfacing the terminal event; do not flush a partial line on error.
  const read = Effect.suspend(function take(): Effect.Effect<Uint8Array, IoError | Cause.Done> {
    const chunk: unknown = socket.read();
    if (chunk instanceof Uint8Array) return Effect.succeed(chunk);
    if (chunk !== null) return Effect.fail(new IoError("lake reply chunk is not bytes"));
    if (failure !== undefined) return Effect.fail(failure);
    if (ended) return Cause.done();
    changed.closeUnsafe();
    return Effect.flatMap(changed.await, take);
  });
  const framer = lineFramer(lakeReplyLineLimit);
  // Completed lines may hold on to the whole read until the next pull.
  let framedBytes = 0;
  const stream = Stream.fromEffectRepeat(read).pipe(
    Stream.map((chunk) => {
      framedBytes = framer.buffered + chunk.byteLength;
      return framer.push(chunk);
    }),
    Stream.concat(Stream.sync(() => framer.end())),
    Stream.flatMap(({ lines, error }) =>
      Stream.fromIteratorSucceed(lines.values(), 1).pipe(
        Stream.mapEffect((line) => Effect.fromResult(decodeLakeReply(line))),
        Stream.tap((reply) =>
          Effect.sync(() => {
            if (reply.kind === "failed" || reply.kind === "stopped") finish(reply.kind);
            else if (!Deferred.isDoneUnsafe(terminal)) phase = reply.kind;
          }),
        ),
        Stream.concat(error === undefined ? Stream.empty : Stream.fail(error)),
      ),
    ),
    Stream.onEnd(
      Effect.sync(() => {
        finish("eof");
      }),
    ),
    Stream.tapError(() =>
      Effect.sync(() => {
        finish("reply-error");
        socket.destroy();
      }),
    ),
  );
  const pull = yield* Stream.toPull(stream);
  return {
    get phase() {
      return phase;
    },
    buffered: () => socket.readableLength + framer.buffered + framedBytes,
    terminal: Deferred.await(terminal),
    next: pull.pipe(
      Effect.map(([reply]) => reply),
      Pull.catchDone(() => Effect.succeed(null)),
    ),
  };
});

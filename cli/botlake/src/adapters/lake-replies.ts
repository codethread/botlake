import { closeSync } from "node:fs";
import { connect } from "node:net";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";

import { type Framed, lakeReplyLineLimit, lineFramer } from "../domain/wire/framer.ts";
import { decodeLakeReply, type LakeReply } from "../domain/wire/lake.ts";

// A single observer may lag prepared, ready and stopped/failed, but a faulty runner
// must not turn a slow observer into unbounded storage for 1 MiB messages.
export const makeReplyQueue = Queue.bounded<LakeReply, Error | Cause.Done>(4);

/** The socket owns fd from connect until close. Never close its descriptor a second time. */
export function lakeReplies(fd: number, replies: Queue.Queue<LakeReply, Error | Cause.Done>) {
  const socket = (() => {
    try {
      // @ts-expect-error Bun accepts an already-connected socket fd here (contract-tested).
      return connect({ fd });
    } catch (cause) {
      closeSync(fd);
      throw cause;
    }
  })();
  const terminal = Deferred.makeUnsafe<string>();
  let phase = "spawned";
  const finish = (reason: string) => {
    if (Deferred.doneUnsafe(terminal, Effect.succeed(reason))) phase = reason;
  };
  const fail = (error: Error) => {
    finish("reply-error");
    Queue.failCauseUnsafe(replies, Cause.fail(error));
    socket.destroy();
  };
  const framer = lineFramer(lakeReplyLineLimit);
  const publish = ({ lines, error }: Framed) => {
    for (const line of lines) {
      const decoded = decodeLakeReply(line);
      if (Result.isFailure(decoded)) {
        fail(decoded.failure);
        return;
      }
      const reply = decoded.success;
      if (!Queue.offerUnsafe(replies, reply)) {
        fail(new Error("lake reply channel overflow"));
        return;
      }
      if (reply.kind === "failed" || reply.kind === "stopped") finish(reply.kind);
      else if (!Deferred.isDoneUnsafe(terminal)) phase = reply.kind;
    }
    if (error !== undefined) fail(error);
  };
  socket.on("data", (chunk: Buffer) => {
    publish(framer.push(chunk));
  });
  socket.once("end", () => {
    publish(framer.end());
    finish("eof");
    Queue.endUnsafe(replies);
  });
  socket.once("error", fail);
  return {
    get phase() {
      return phase;
    },
    terminal: Deferred.await(terminal),
    next: Queue.take(replies).pipe(
      Effect.catch((error) => (Cause.isDone(error) ? Effect.succeed(null) : Effect.fail(error))),
    ),
    close() {
      socket.destroy();
      Queue.endUnsafe(replies);
    },
  };
}

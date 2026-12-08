import { type ClientRequest, type IncomingMessage, request } from "node:http";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { LakeStreamLost } from "../ports/lake-stream-lost.ts";
import {
  LakeRequestFailed,
  LakeTransport,
  type LakeTransportPort,
} from "../ports/lake-transport.ts";

const rejectedReplyLimit = 4 * 1024 * 1024 + 1;

/**
 * `node:http` with `socketPath` and no agent. Bun's `fetch` queues requests beyond a process-wide
 * limit (256 by default, raised only by the environment at process start) without telling the
 * caller; `node:http` has no such queue. See test/contract/transport/saturation-probe.ts.
 */
export const nodeHttpTransport: LakeTransportPort = {
  // The exchange is already covered by invoke.open; the scope lives through the relay.
  post: Effect.fnUntraced(function* (
    socket: string,
    body: Uint8Array,
    observeBuffer?: (read: () => number) => void,
  ) {
    let incoming: IncomingMessage | undefined;
    let rejectedBytes = 0;
    let call: ClientRequest | undefined;
    const cancel = Effect.sync(() => {
      call?.destroy();
    });
    yield* Effect.addFinalizer(() => cancel);
    const reply = yield* Effect.callback<IncomingMessage, LakeRequestFailed>((resume) => {
      const req = request(
        {
          socketPath: socket,
          path: "/v1/invoke",
          method: "POST",
          agent: false,
          headers: { "content-type": "application/json", "content-length": body.byteLength },
        },
        (response) => {
          incoming = response;
          resume(Effect.succeed(response));
        },
      );
      call = req;
      observeBuffer?.(() => req.writableLength + (incoming?.readableLength ?? 0) + rejectedBytes);
      const fail = (cause: unknown) => {
        resume(
          Effect.fail(
            new LakeRequestFailed({ message: `lake request failed: ${String(cause)}`, cause }),
          ),
        );
      };
      req.on("error", fail);
      // A lake never upgrades; the request would otherwise wait for a response that never comes.
      req.on("upgrade", (response, connection) => {
        connection.destroy();
        resume(
          Effect.fail(
            new LakeRequestFailed({
              message: `lake rejected invocation: unexpected ${response.statusCode ?? 0} upgrade`,
              status: response.statusCode ?? 0,
            }),
          ),
        );
      });
      // A normal close after headers already settled the request; only a missing reply is a failure.
      req.on("close", () => {
        if (incoming === undefined) fail("connection closed before a reply");
      });
      req.end(body);
      return cancel;
    });
    if (reply.statusCode !== 200) {
      const raw = yield* Effect.promise(() =>
        readAtMost(reply, rejectedReplyLimit, (length) => {
          rejectedBytes = length;
        }),
      );
      rejectedBytes = 0;
      return yield* new LakeRequestFailed({
        message: `lake rejected invocation: ${raw.trim()}`,
        status: reply.statusCode ?? 0,
      });
    }
    return Stream.fromAsyncIterable(chunks(reply), (cause) => new LakeStreamLost({ cause }));
  }),
};

/**
 * The reply's bytes, pulled one buffered chunk at a time so a slow reader leaves backpressure on
 * the socket. A failure is raised only once every byte that arrived before it has been yielded.
 * Listeners attach now, so an end or failure before the first pull is not missed.
 */
function chunks(reply: IncomingMessage): AsyncGenerator<Uint8Array> {
  let ended = false as boolean;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const changed = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });
  reply.on("readable", notify);
  reply.on("end", () => {
    ended = true;
    notify();
  });
  reply.on("error", (error) => {
    failure ??= error;
    notify();
  });
  reply.on("close", () => {
    if (!ended) failure ??= new Error("connection closed before the reply ended");
    notify();
  });
  return (async function* () {
    for (;;) {
      for (let chunk: unknown = reply.read(); chunk !== null; chunk = reply.read()) {
        if (!(chunk instanceof Uint8Array)) throw new TypeError("lake reply chunk is not bytes");
        yield chunk;
      }
      if (ended) return;
      if (failure !== undefined) throw failure;
      await changed();
    }
  })();
}

async function readAtMost(
  reply: IncomingMessage,
  limit: number,
  buffered: (size: number) => void,
): Promise<string> {
  const read: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of chunks(reply)) {
      read.push(chunk.subarray(0, limit - length));
      length += Math.min(chunk.byteLength, limit - length);
      buffered(length);
      if (length === limit) break;
    }
  } catch {
    // A reply cut short still names what arrived; Go ignores this read's error too.
  }
  return Buffer.concat(read).toString("utf8");
}

export const nodeHttpTransportLayer = Layer.succeed(LakeTransport, nodeHttpTransport);

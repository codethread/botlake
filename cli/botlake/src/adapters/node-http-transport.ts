import { type ClientRequest, type IncomingMessage, request } from "node:http";

import * as NodeStream from "@effect/platform-bun/BunStream";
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
    const bytes = NodeStream.fromReadable({
      evaluate: () => reply,
      onError: (cause) => new LakeStreamLost({ cause }),
      chunkSize: 1,
    });
    if (reply.statusCode === 200) return bytes;

    const read: Uint8Array[] = [];
    yield* Stream.runForEachWhile(bytes, (chunk) =>
      Effect.sync(() => {
        const prefix = chunk.subarray(0, rejectedReplyLimit - rejectedBytes);
        read.push(prefix);
        rejectedBytes += prefix.byteLength;
        return rejectedBytes < rejectedReplyLimit;
      }),
    ).pipe(
      // A reply cut short still names what arrived; Go ignores this read's error too.
      Effect.ignore,
    );
    const raw = Buffer.concat(read, rejectedBytes).toString("utf8");
    rejectedBytes = 0;
    return yield* new LakeRequestFailed({
      message: `lake rejected invocation: ${raw.trim()}`,
      status: reply.statusCode ?? 0,
    });
  }),
};

export const nodeHttpTransportLayer = Layer.succeed(LakeTransport, nodeHttpTransport);

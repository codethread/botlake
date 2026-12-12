import { Socket } from "node:net";

import * as Effect from "effect/Effect";

import type { Json } from "../core/json.ts";
import { PeerFault } from "./peer-fault.ts";

const frameLimit = 16 * 1024 * 1024;

export interface PeerRequest {
  readonly operation: string;
  readonly workspace: string;
  readonly cwd: string;
  readonly payload: Json;
}

/** One wire-v1 request per connection. Read only on demand; don't half-close after writing. */
export const openPeerSocket = Effect.fnUntraced(function* (socket: string, request: PeerRequest) {
  const connection = yield* Effect.acquireRelease(
    Effect.try({ try: () => new Socket(), catch: transportFault }),
    (opened) =>
      Effect.sync(() => {
        opened.destroy();
      }),
  );
  const { chunk } = yield* Effect.try({
    try: () => setup(connection, socket, request),
    catch: transportFault,
  });
  let buffer = "";
  const line = Effect.gen(function* () {
    for (;;) {
      const newline = buffer.indexOf("\n");
      const frame = newline < 0 ? buffer : buffer.slice(0, newline);
      if (Buffer.byteLength(frame) > frameLimit)
        return yield* new PeerFault({
          code: "transport",
          message: "Botlake response frame exceeds 16 MiB",
          details: null,
        });
      if (newline >= 0) {
        buffer = buffer.slice(newline + 1);
        return frame;
      }
      buffer += yield* chunk;
    }
  });
  return { line };
});

// -- Private helpers --

function setup(connection: Socket, path: string, request: PeerRequest) {
  const output = `${JSON.stringify({
    protocol_version: 1,
    request_id: crypto.randomUUID(),
    ...request,
  })}\n`;
  let pending: ((result: Effect.Effect<string, PeerFault>) => void) | undefined;
  let terminal: PeerFault | undefined;

  function finish(result: Effect.Effect<string, PeerFault>): void {
    const resume = pending;
    pending = undefined;
    resume?.(result);
  }
  function ended(fault: PeerFault): void {
    terminal ??= fault;
    finish(Effect.fail(terminal));
  }

  connection.setEncoding("utf8");
  connection.pause();
  connection.on("data", (text: string) => {
    connection.pause();
    finish(Effect.succeed(text));
  });
  connection.once("error", (error) => {
    ended(transportFault(error));
  });
  function disconnected(): void {
    ended(
      new PeerFault({
        code: "transport",
        message: "Botlake connection closed; request not replayed",
        details: null,
      }),
    );
  }
  connection.once("end", disconnected);
  connection.once("close", disconnected);
  connection.connect({ path });
  connection.write(output);

  return {
    chunk: Effect.callback<string, PeerFault>((resume) => {
      if (terminal !== undefined) {
        resume(Effect.fail(terminal));
        return;
      }
      pending = resume;
      connection.resume();
      return Effect.sync(() => {
        pending = undefined;
        connection.pause();
      });
    }),
  };
}

function transportFault(error: unknown): PeerFault {
  return new PeerFault({
    code: "transport",
    message: `Botlake connection failed; request not replayed: ${String(error)}`,
    details: null,
  });
}

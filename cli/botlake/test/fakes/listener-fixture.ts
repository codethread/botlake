import { Cause, Effect } from "effect";

import { listenUnix } from "../../src/adapters/listener.ts";

/** Let blackbox clients drive a real supervisor socket without importing Effect themselves. */
export async function listenForClients(
  path: string,
  handle: (
    line: Uint8Array,
    reply: { hasReadEOF(): boolean; write(bytes: Uint8Array): Promise<void> },
  ) => Promise<void>,
  onFailure: (error: unknown) => void,
) {
  const listener = await Effect.runPromise(
    listenUnix(
      path,
      (line, reply) =>
        Effect.promise(() =>
          handle(line, {
            hasReadEOF: reply.hasReadEOF,
            write: (bytes) => Effect.runPromise(reply.write(bytes)),
          }),
        ),
      (cause) => {
        onFailure(Cause.squash(cause));
      },
    ),
  );
  return { close: () => Effect.runPromise(listener.close) };
}

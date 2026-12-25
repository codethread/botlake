/**
 * Quiet streams stay connected (plan: Relay, Tests). A lake may say nothing for longer than any
 * HTTP idle default, before its headers or between frames, and the transport must not cut it.
 *
 * Takes about 310 s, so it runs only when asked:
 *
 *   cd cli/botlake/test/contract && BOTLAKE_QUIET_CONTRACT=1 bun test transport/quiet.test.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { nodeHttpTransport } from "../../../src/adapters/node-http-transport.ts";
import { type Lakes, startLakes, steer } from "./support.ts";

const quietMs = 310_000;
// The lake's timer follows clock corrections and the client's stopwatch does not, so an NTP
// adjustment mid-test can make the wait measure a few milliseconds short.
const measuredMs = quietMs - 1_000;
const enabled = process.env["BOTLAKE_QUIET_CONTRACT"] === "1";

let lakes: Lakes | undefined;
beforeAll(async () => {
  if (enabled) lakes = await startLakes(1);
});
afterAll(() => lakes?.stop());

test.skipIf(!enabled)(
  "a reply quiet for 310 s before headers and mid-stream still arrives",
  async () => {
    const socket = lakes?.sockets[0];
    if (socket === undefined) throw new Error("quiet contract lake not started");
    const read = (route: string) =>
      Effect.scoped(
        nodeHttpTransport
          .post(socket, steer({ route, id: route, ms: quietMs }))
          .pipe(Effect.andThen(Stream.runCollect)),
      ).pipe(
        Effect.map((chunks) => Buffer.concat(chunks).toString()),
        Effect.timed,
      );
    const [[headersMs, headers], [gapMs, gap]] = await Effect.runPromise(
      Effect.all([read("delay"), read("gap")], { concurrency: 2 }),
    );
    expect(headers).toBe(`{"kind":"result"}\n`);
    expect(gap).toBe(`{"kind":"stream"}\n{"kind":"end"}\n`);
    expect(Duration.toMillis(headersMs)).toBeGreaterThanOrEqual(measuredMs);
    expect(Duration.toMillis(gapMs)).toBeGreaterThanOrEqual(measuredMs);
  },
  quietMs + 20_000,
);

/**
 * Contract for the `node:http` lake transport against runner-shaped servers in another process
 * (lakes.ts). The 310 s quiet-stream contract is in quiet.test.ts.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:net";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { nodeHttpTransport } from "../../../src/adapters/node-http-transport.ts";
import { countedTransport, UpstreamSaturated } from "../../../src/application/upstream-limit.ts";
import { type Lakes, startLakes, steer } from "./support.ts";

let lakes: Lakes;
let a: string;
let b: string;
beforeAll(async () => {
  lakes = await startLakes(2);
  a = lakes.sockets[0] ?? "";
  b = lakes.sockets[1] ?? "";
});
afterAll(() => lakes.stop());

const decoder = new TextDecoder();
const collect = (socket: string, body: object) =>
  Effect.scoped(
    Effect.gen(function* () {
      const bytes = yield* nodeHttpTransport.post(socket, steer(body));
      const chunks: string[] = [];
      const exit = yield* bytes.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => chunks.push(decoder.decode(chunk)))),
        Effect.exit,
      );
      return { text: chunks.join(""), exit };
    }),
  );

test("relays a reply's bytes and ends", async () => {
  const { text, exit } = await Effect.runPromise(collect(a, { route: "ping" }));
  expect(text).toBe("pong");
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("a non-200 reply becomes a rejection, capped at 4 MiB + 1 and trimmed", async () => {
  const small = await Effect.runPromise(Effect.flip(collect(a, { route: "reject", bytes: 3 })));
  expect(small.message).toBe("lake rejected invocation: xxx");

  const large = await Effect.runPromise(
    Effect.flip(collect(a, { route: "reject", bytes: 5 * 1024 * 1024 })),
  );
  expect(large.message).toBe(`lake rejected invocation: ${"x".repeat(4 * 1024 * 1024)}`);

  // ECMAScript trim removes BOM, NBSP and LF, but leaves NEL in the leading text.
  const unicode = await Effect.runPromise(
    Effect.flip(collect(a, { route: "reject", text: "\u0085\u3000\uFEFFx\uFEFF\u00A0\n" })),
  );
  expect(unicode.message).toBe("lake rejected invocation: \u0085\u3000\uFEFFx");

  // Trimming is linear: a long interior run of spaces must not stall every other lake's relay.
  // Measured here, because a test timeout cannot fire while the thread is held. A pattern
  // anchored at the end took minutes on this input.
  const interior = `a${" ".repeat(1024 * 1024)}b`;
  const began = performance.now();
  const spaced = await Effect.runPromise(
    Effect.flip(collect(a, { route: "reject", text: ` ${interior}\n` })),
  );
  expect(performance.now() - began).toBeLessThan(2000);
  expect(spaced.message).toBe(`lake rejected invocation: ${interior}`);
});

test("does not follow a redirect", async () => {
  const error = await Effect.runPromise(Effect.flip(collect(a, { route: "redirect" })));
  expect(error).toMatchObject({ status: 302, message: "lake rejected invocation: moved" });
});

test("a missing socket is unreachable", async () => {
  const error = await Effect.runPromise(Effect.flip(collect(`${a}.missing`, { route: "ping" })));
  expect(error.status).toBeUndefined();
  expect(error.message).toStartWith("lake request failed: ");
});

test("closing the scope reaches the lake within 500 ms before headers", async () => {
  for (const [route, event] of [
    ["quiet", "cancel"],
    ["headers", "abort"],
  ] as const) {
    const id = `before-${route}`;
    const fiber = Effect.runFork(Effect.scoped(nodeHttpTransport.post(a, steer({ route, id }))));
    expect(await lakes.next("arrive", id)).toBeDefined();
    const closed = Date.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    const seen = await lakes.next(event, id, 1_000);
    expect((seen?.at ?? Infinity) - closed, route).toBeLessThan(500);
  }
});

test("closing the scope reaches the lake's stream cancel within 500 ms mid-stream", async () => {
  const id = "mid-stream";
  const exchange = await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const bytes = yield* Scope.provide(
        nodeHttpTransport.post(a, steer({ route: "stream", id })),
        scope,
      );
      const first = Promise.withResolvers<void>();
      // A relay blocked on the quiet stream after its first frame.
      const reader = yield* bytes.pipe(
        Stream.runForEach(() =>
          Effect.sync(() => {
            first.resolve();
          }),
        ),
        Effect.exit,
        Effect.forkDetach,
      );
      yield* Effect.promise(() => first.promise);
      const closed = Date.now();
      yield* Scope.close(scope, Exit.void);
      return { closed, reader };
    }),
  );
  const seen = await lakes.next("cancel", id, 1_000);
  expect((seen?.at ?? Infinity) - exchange.closed).toBeLessThan(500);
  const ended = await Effect.runPromise(
    Fiber.join(exchange.reader).pipe(Effect.timeout("500 millis")),
  );
  expect(Exit.isFailure(ended)).toBe(true);
});

test("beyond the runtime's 256, other lakes progress; beyond ours, a typed refusal", async () => {
  const limit = 300;
  const counted = countedTransport(nodeHttpTransport, limit);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        for (let index = 0; index < limit; index++) {
          const route = index % 2 === 0 ? "headers" : "stream";
          yield* counted.post(a, steer({ route, id: `held-${index}` })).pipe(Effect.forkScoped);
        }
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 5_000;
          while (lakes.arrived("held-") < limit && Date.now() < deadline) await Bun.sleep(5);
        });
        expect(lakes.arrived("held-")).toBe(limit);
        expect(counted.gauge().open).toBe(limit);

        const refused = yield* Effect.scoped(
          counted.post(b, steer({ route: "ping", id: "over" })),
        ).pipe(Effect.flip);
        expect(refused).toBeInstanceOf(UpstreamSaturated);
        expect(counted.gauge()).toEqual({ open: limit, limit, refused: 1 });

        const ping = yield* Effect.scoped(
          nodeHttpTransport
            .post(b, steer({ route: "ping", id: "past-runtime" }))
            .pipe(Effect.andThen(Stream.runCollect)),
        ).pipe(Effect.timeout("2 seconds"));
        expect(decoder.decode(ping[0])).toBe("pong");
      }),
    ),
  );
  expect(lakes.events.some((event) => event.id === "over")).toBe(false);
  expect(counted.gauge().open).toBe(0);
});

test("lake death mid-stream ends the bytes after what was delivered", async () => {
  // Read at once; stall after the first chunk; or read only after the lake has died.
  for (const [before, stall] of [
    [0, 0],
    [0, 500],
    [500, 0],
  ] as const) {
    const dying = await startLakes(1);
    try {
      const socket = dying.sockets[0] ?? "";
      const { text, exit } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bytes = yield* nodeHttpTransport.post(socket, steer({ route: "die" }));
            yield* Effect.sleep(before);
            // A slow relay: the rest arrives, and the lake dies, while nobody reads.
            const chunks: string[] = [];
            const ended = yield* bytes.pipe(
              Stream.runForEach((chunk) =>
                Effect.promise(async () => {
                  if (chunks.length === 0) await Bun.sleep(stall);
                  chunks.push(decoder.decode(chunk));
                }),
              ),
              Effect.exit,
            );
            return { text: chunks.join(""), exit: ended };
          }),
        ),
      );
      expect(text, `before ${before}, stall ${stall}`).toBe(`{"kind":"stream"}\n{"kind":"item"}\n`);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("LakeStreamLost");
    } finally {
      await dying.stop();
    }
  }
});

test("a socket that answers without an HTTP reply fails the request and frees its slot", async () => {
  const replies = {
    upgrade: "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lake\r\n\r\n",
    silent: "",
  };
  for (const [name, reply] of Object.entries(replies)) {
    const socket = `${a}.${name}`;
    const server = createServer((connection) => {
      connection.once("data", () => {
        connection.end(reply);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(socket, resolve);
    });
    try {
      const counted = countedTransport(nodeHttpTransport, 1);
      const error = await Effect.runPromise(
        Effect.flip(Effect.scoped(counted.post(socket, steer({ route: "ping" })))).pipe(
          Effect.timeout("2 seconds"),
        ),
      );
      expect(error.message, name).toStartWith(
        name === "upgrade" ? "lake rejected invocation" : "lake request failed",
      );
      expect(counted.gauge().open).toBe(0);
    } finally {
      server.close();
    }
  }
});

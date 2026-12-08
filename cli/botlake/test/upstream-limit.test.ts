import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { countedTransport, UpstreamSaturated } from "../src/application/upstream-limit.ts";
import { LakeRequestFailed, LakeTransport } from "../src/ports/lake-transport.ts";
import { fakeLakeTransport } from "./fakes/lake-transport.ts";

const body = new TextEncoder().encode("{}");

test("refuses beyond the limit before the transport sees the invocation", async () => {
  const lake = fakeLakeTransport();
  await Effect.runPromise(
    Effect.gen(function* () {
      const counted = countedTransport(yield* LakeTransport, 2);
      const first = yield* Scope.make();
      yield* Scope.provide(counted.post("a.sock", body).pipe(Effect.asVoid), first);
      yield* Effect.scoped(counted.post("a.sock", body).pipe(Effect.andThen(Effect.never))).pipe(
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      expect(counted.gauge()).toEqual({ open: 2, limit: 2, refused: 0 });

      const refused = yield* Effect.scoped(counted.post("b.sock", body)).pipe(Effect.flip);
      expect(refused).toBeInstanceOf(UpstreamSaturated);
      expect(refused.message).toContain("limit of 2");
      expect(lake.exchanges.map((exchange) => exchange.socket)).toEqual(["a.sock", "a.sock"]);
      expect(counted.gauge()).toEqual({ open: 2, limit: 2, refused: 1 });

      yield* Scope.close(first, Exit.void);
      expect(lake.exchanges[0]?.closed).toBe(true);
      expect(counted.gauge().open).toBe(1);
      yield* Effect.scoped(counted.post("b.sock", body).pipe(Effect.asVoid));
      expect(lake.exchanges.at(-1)?.socket).toBe("b.sock");
    }).pipe(Effect.provide(lake.layer)),
  );
});

test("releases the slot when the exchange fails or is interrupted before headers", async () => {
  let quiet = true;
  const lake = fakeLakeTransport(() =>
    quiet
      ? Effect.never
      : Effect.fail(
          new LakeRequestFailed({ status: 400, message: "lake rejected invocation: no" }),
        ),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const counted = countedTransport(yield* LakeTransport, 1);
      const waiting = yield* Effect.scoped(counted.post("a.sock", body)).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(counted.gauge().open).toBe(1);
      yield* Fiber.interrupt(waiting);
      expect(lake.exchanges[0]?.closed).toBe(true);
      expect(counted.gauge().open).toBe(0);

      quiet = false;
      const rejected = yield* Effect.scoped(counted.post("a.sock", body)).pipe(Effect.flip);
      expect(rejected.message).toBe("lake rejected invocation: no");
      expect(counted.gauge()).toEqual({ open: 0, limit: 1, refused: 0 });
    }).pipe(Effect.provide(lake.layer)),
  );
});

test("the fake relays pushed bytes, then a loss after them", async () => {
  const lake = fakeLakeTransport();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = yield* LakeTransport;
        const bytes = yield* transport.post("a.sock", body);
        const [exchange] = lake.exchanges;
        exchange?.push("one\n");
        exchange?.push("two\n");
        exchange?.lose();
        const seen: string[] = [];
        const exit = yield* bytes.pipe(
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              seen.push(new TextDecoder().decode(chunk));
            }),
          ),
          Effect.exit,
        );
        return { seen, lost: Exit.isFailure(exit) };
      }).pipe(Effect.provide(lake.layer)),
    ),
  );
  expect(result).toEqual({ seen: ["one\n", "two\n"], lost: true });
});

test("closing its scope aborts a fake exchange before headers and mid-stream", async () => {
  const quiet = fakeLakeTransport(() => Effect.never);
  const open = fakeLakeTransport();
  const [beforeHeaders, midStream] = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Scope.make();
      const waiting = yield* Effect.gen(function* () {
        const transport = yield* LakeTransport;
        return yield* transport.post("a.sock", body);
      }).pipe(Scope.provide(first), Effect.provide(quiet.layer), Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Scope.close(first, Exit.void);
      const refused = yield* Fiber.join(waiting).pipe(Effect.flip);

      const second = yield* Scope.make();
      const bytes = yield* Effect.gen(function* () {
        const transport = yield* LakeTransport;
        return yield* transport.post("a.sock", body);
      }).pipe(Scope.provide(second), Effect.provide(open.layer));
      const reader = yield* Stream.runCollect(bytes).pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Scope.close(second, Exit.void);
      return [refused, yield* Fiber.join(reader)] as const;
    }),
  );
  expect(beforeHeaders.message).toBe("lake request failed: aborted");
  expect(midStream.message).toBe("lake response ended early: aborted");
});

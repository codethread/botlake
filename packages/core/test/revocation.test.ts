import { expect, test } from "bun:test";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { makeUnless } from "../src/runtime/revocation.ts";

test("revocation answers before cleanup and caller cancellation leaves the other waiters alone", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const why = { _tag: "Retired" as const, message: "selected route retired" };
      const old = yield* SubscriptionRef.make<typeof why | null>(null);
      const current = yield* SubscriptionRef.make<typeof why | null>(null);
      const unless = yield* makeUnless((cause) => {
        throw Cause.squash(cause);
      });
      const published: string[] = [];
      const started = yield* Deferred.make<void>();
      const liveStarted = yield* Deferred.make<void>();
      const cancelledStarted = yield* Deferred.make<void>();
      const late = yield* Deferred.make<void>();
      const read = (route: typeof old, label: string, entered: Deferred.Deferred<void>) => {
        const work = Deferred.done(entered, Exit.void).pipe(
          Effect.andThen(Effect.sleep(100)),
          Effect.as(label),
        );
        const deaf = work.pipe(
          Effect.tap(() => Deferred.done(late, Exit.void)),
          Effect.uninterruptible,
        );
        return unless(route, (reason) => reason ?? undefined, label === "old" ? deaf : work).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              published.push(value);
            }),
          ),
        );
      };
      const retired = yield* Effect.forkChild(read(old, "old", started));
      const live = yield* Effect.forkChild(read(current, "live", liveStarted));
      const cancelled = yield* Effect.forkChild(read(current, "cancelled", cancelledStarted));
      yield* Deferred.await(started);
      yield* Deferred.await(liveStarted);
      yield* Deferred.await(cancelledStarted);
      yield* SubscriptionRef.set(old, why);
      expect(yield* Effect.flip(Fiber.join(retired))).toBe(why);
      expect(yield* Deferred.isDone(late)).toBe(false);
      yield* Fiber.interrupt(cancelled);
      const stopped = yield* Fiber.await(cancelled);
      expect(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)).toBe(true);
      expect(published).toEqual([]);
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(live)).toBe("live");
      yield* Deferred.await(late);
      expect(published).toEqual(["live"]);
      const admission = yield* Effect.flip(
        unless(old, (reason) => reason ?? undefined, Effect.die("retired work started")),
      );
      expect(admission).toBe(why);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

test("the provider owns a retired read's acquired resource and hears its cleanup defect", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const why = { _tag: "Retired" as const };
      const state = yield* SubscriptionRef.make<typeof why | null>(null);
      const defect = new Error("read release failed");
      const provider = yield* Scope.fork(yield* Effect.scope);
      const defects: unknown[] = [];
      const unless = yield* Scope.provide(provider)(
        makeUnless((cause) => {
          defects.push(Cause.squash(cause));
        }),
      );
      const acquired = yield* Deferred.make<Scope.Scope>();
      const callerScope = yield* Scope.fork(yield* Effect.scope);
      const cleanupStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const read = Effect.acquireRelease(
        Effect.scope.pipe(Effect.flatMap((scope) => Deferred.succeed(acquired, scope))),
        () =>
          Deferred.done(cleanupStarted, Exit.void).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die(defect)),
          ),
      ).pipe(Effect.andThen(Effect.never));
      const caller = yield* Effect.forkChild(
        Scope.use(callerScope)(unless(state, (value) => value ?? undefined, read)),
      );
      const readerScope = yield* Deferred.await(acquired);
      yield* SubscriptionRef.set(state, why);
      // Do not let a regression deadlock the test: check the caller before opening the cleanup gate.
      yield* Deferred.await(cleanupStarted);
      yield* Effect.yieldNow;
      const answered = caller.pollUnsafe();
      yield* Deferred.done(release, Exit.void);
      expect(readerScope).not.toBe(callerScope);
      expect(answered !== undefined && Exit.isFailure(answered)).toBe(true);
      expect(yield* Effect.flip(Fiber.join(caller))).toBe(why);
      yield* Scope.close(provider, Exit.void);
      expect(defects).toEqual([defect]);
    }).pipe(Effect.scoped),
  );
});

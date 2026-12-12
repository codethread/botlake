import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * Own pending cleanup in the provider's scope, not the caller's. Publish retirement as a final
 * state before closing that scope. The caller still checks authority in the committing transaction.
 */
export function makeUnless(reportDefect: (cause: Cause.Cause<unknown>) => void) {
  return Effect.map(FiberSet.make(), (readers) => {
    return Effect.fnUntraced(function* <S, Why, A, E, R>(
      state: SubscriptionRef.SubscriptionRef<S>,
      reason: (state: S) => Why | undefined,
      work: Effect.Effect<A, E, R>,
    ): Effect.fn.Return<A, E | Why, Exclude<R, Scope.Scope>> {
      const check = SubscriptionRef.get(state).pipe(
        Effect.flatMap((value) => {
          const why = reason(value);
          return why === undefined ? Effect.void : Effect.fail(why);
        }),
      );
      yield* check;
      const retired = SubscriptionRef.changes(state).pipe(
        Stream.runForEach((value) => {
          const why = reason(value);
          return why === undefined ? Effect.void : Effect.fail(why);
        }),
        Effect.andThen(Effect.never),
      );
      const owned = check.pipe(
        Effect.andThen(work),
        Effect.scoped,
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && Cause.hasDies(exit.cause)
            ? Effect.sync(() => {
                reportDefect(exit.cause);
              })
            : Effect.void,
        ),
        Effect.exit,
      );
      return yield* Effect.acquireUseRelease(
        FiberSet.run(readers, owned, {
          startImmediately: false,
        }),
        (fiber) =>
          Effect.raceFirst(
            retired,
            Fiber.await(fiber).pipe(
              Effect.flatMap((exit) => check.pipe(Effect.andThen(exit), Effect.flatten)),
            ),
          ),
        // Joining here would put the loser's finalizers back on the waiting caller's path.
        (fiber) =>
          Effect.sync(() => {
            fiber.interruptUnsafe();
          }),
      );
    });
  });
}

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { failureValues } from "./effect-bridge.ts";

export const foreignGraceNanos = 2_000_000_000n;
const totalNanos = 3_000_000_000n;

type Finalizer = (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;

/** One clock for both phases. The last second is reserved for attempting finalizers. */
export const makeShutdownBudget = Effect.fnUntraced(function* () {
  const began = yield* Clock.monotonicTimeNanos;
  const supervision = yield* Scope.make();
  const closing = yield* Scope.provide(supervision)(FiberSet.make());

  const attempt = Effect.fnUntraced(function* <A, E>(
    phase: "drain" | "close",
    work: Effect.Effect<A, E>,
  ) {
    // Always enter the work, even at the deadline. A timeout around Scope.close would join
    // its masked finalizers; race only the interruptible observation of its outcome instead.
    const fiber = yield* FiberSet.run(closing, Effect.exit(work));
    const finished = fiber.pollUnsafe();
    if (finished !== undefined) return yield* finished;
    const now = yield* Clock.monotonicTimeNanos;
    const remaining = began + (phase === "drain" ? foreignGraceNanos : totalNanos) - now;
    if (remaining > 0n) {
      const wait = Effect.interruptible(Fiber.join(fiber));
      const outcome = yield* Effect.timeoutOption(wait, Duration.nanos(remaining));
      if (Option.isSome(outcome)) return outcome.value;
    }
    fiber.interruptUnsafe();
    return null;
  });

  const finish = Effect.fnUntraced(function* (
    phase: "drain" | "close",
    name: string,
    work: Effect.Effect<void, unknown>,
    onAbandon?: () => readonly Error[],
  ) {
    const result = yield* attempt(phase, work);
    if (result === null) {
      const pending = onAbandon?.();
      return pending !== undefined && pending.length > 0 ? pending : [abandoned(name)];
    }
    return Exit.isFailure(result) ? failureValues(result.cause) : [];
  });

  const closeOwner = Effect.fnUntraced(function* (
    name: string,
    owner: Scope.Closeable,
    exit: Exit.Exit<unknown, unknown>,
  ) {
    const errors: unknown[] = [];
    const closed = yield* Effect.exit(closeScope(name, owner, exit));
    if (Exit.isFailure(closed)) errors.push(...failureValues(closed.cause));
    return errors;

    function closeScope(
      path: string,
      scope: Scope.Closeable,
      outcome: Exit.Exit<unknown, unknown>,
    ): Effect.Effect<void> {
      return Effect.suspend(() => {
        // Effect 4.2 scopeCloseUnsafe reads the open slots at close; Scope.fork keys a slot
        // by its child. The nested finalizer fixture pins both layouts. Keep the keys so
        // stock close seals admission, detaches and visits registrations in their own order.
        const state = scope.state;
        const { _tag: status } = state;
        if (status === "Open") {
          if (state.finalizer !== undefined && state.finalizerKey !== undefined)
            state.finalizer = bound(path, scope, 1, state.finalizerKey, state.finalizer);
          if (state.finalizers !== undefined) {
            let index = state.finalizers.size;
            for (const [key, finalizer] of state.finalizers)
              state.finalizers.set(key, bound(path, scope, index--, key, finalizer));
          }
        }
        return Scope.close(scope, outcome);
      });
    }

    function bound(
      path: string,
      parent: Scope.Closeable,
      index: number,
      key: object,
      finalizer: Finalizer,
    ): Finalizer {
      if (isForkedChild(key, parent))
        return (outcome) => closeScope(`${path} child scope #${index}`, key, outcome);

      return Effect.fnUntraced(function* (outcome) {
        // Only bound the join of an individual masked callback, never the whole chain.
        const work = Scope.make().pipe(
          Effect.flatMap((child) =>
            Scope.addFinalizerExit(child, finalizer).pipe(
              Effect.andThen(Scope.close(child, outcome)),
            ),
          ),
        );
        const label = `${path} finalizer #${index}`;
        errors.push(
          ...(yield* finish("close", label, work, () => [
            abandoned(`${label}; cleanup continued without waiting`),
          ])),
        );
      });
    }
  });

  return {
    drain: (name: string, work: Effect.Effect<void, unknown>, onAbandon?: () => readonly Error[]) =>
      finish("drain", name, work, onAbandon),
    finalize: (name: string, work: Effect.Effect<void, unknown>) => finish("close", name, work),
    closeOwner,
    // Any remaining masked finalizers already received interruption. Do not join them again.
    release: FiberSet.size(closing).pipe(
      Effect.flatMap((size) => (size === 0 ? Scope.close(supervision, Exit.void) : Effect.void)),
    ),
  };
});

function isForkedChild(key: object, parent: Scope.Scope): key is Scope.Closeable {
  return (
    "parent" in key &&
    key.parent === parent &&
    "~effect/Scope/Closeable" in key &&
    key["~effect/Scope/Closeable"] === "~effect/Scope/Closeable"
  );
}

function abandoned(owner: string): Error {
  return new Error(`Shutdown abandoned ${owner}`);
}

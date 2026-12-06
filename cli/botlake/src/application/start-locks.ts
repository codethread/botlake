import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** Canonical workspace keys are live only while a start holds or is waiting for its permit. */
export function makeStartLocks() {
  const locks = new Map<string, { readonly permit: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(path: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let lock = locks.get(path);
        if (lock === undefined) {
          lock = { permit: Semaphore.makeUnsafe(1), users: 0 };
          locks.set(path, lock);
        }
        lock.users += 1;
        return lock;
      }),
      ({ permit }) => permit.withPermit(effect),
      (lock) =>
        Effect.sync(() => {
          lock.users -= 1;
          if (lock.users === 0) locks.delete(path);
        }),
    );
}

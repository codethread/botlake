import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { isFault, type Fault } from "../core/json.ts";
import { foreignGraceNanos } from "./shutdown-budget.ts";

interface ForeignOwnerOptions {
  readonly label: string;
  readonly remainingGrace?: Effect.Effect<Duration.Duration>;
  readonly report: (failure: ForeignCleanupFailure) => void;
  readonly reason: () => unknown;
  /** The caller can have a terminal before the owner's signal aborts. */
  readonly revocation?: () => { readonly reason: unknown } | undefined;
  /** Revoke when this signal aborts, for an owner whose stop belongs to someone else. */
  readonly stop?: AbortSignal;
}

export interface ForeignCleanupFailure {
  readonly owner: string;
  readonly cause: unknown;
  readonly kind: "abandoned" | "close-failed" | "late-failed";
}

type ForeignOwner = Effect.Success<ReturnType<typeof makeForeignOwner>>;

/** One admission and revocation barrier for all foreign work held by this owner. */
export const makeForeignOwner = Effect.fnUntraced(function* (options: ForeignOwnerOptions) {
  const scope = yield* Effect.scope;
  const lifetime = foreignLifetime(options);
  let end: bigint | undefined;
  const remainingGrace =
    options.remainingGrace ??
    Clock.monotonicTimeNanos.pipe(
      Effect.map((now) => {
        end ??= now + foreignGraceNanos;
        return Duration.nanos(end > now ? end - now : 0n);
      }),
    );
  const jobs = new Map<() => void, Effect.Effect<void>>();
  let revoked = false;

  function isRevoked(): boolean {
    const { _tag: status } = scope.state;
    return revoked || status === "Closed";
  }

  function revoke(): void {
    if (revoked) return;
    revoked = true;
    lifetime.stop();
    for (const stop of jobs.keys()) stop();
  }
  options.stop?.addEventListener("abort", revoke, { once: true });

  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() => {
      if (jobs.size === 0 && options.reason() === undefined) return Effect.void;
      // Let the caller's already-published terminal leave before entering foreign cleanup.
      return Effect.yieldNow.pipe(
        Effect.andThen(
          Effect.suspend(() => {
            revoke();
            return Effect.forEach([...jobs.values()].toReversed(), (cleanup) => cleanup, {
              concurrency: 1,
              discard: true,
            });
          }),
        ),
      );
    }),
  );

  function admit<A, E>(
    start: () => Effect.Effect<A, E>,
    stop: () => void,
    cleanup: Effect.Effect<void>,
  ) {
    return Effect.suspend(() => {
      if (isRevoked()) return Effect.interrupt;
      jobs.set(stop, cleanup);
      return start();
    });
  }
  return {
    ...options,
    remainingGrace,
    signal: lifetime.signal,
    admit,
    isRevoked,
    revoke,
    settled(stop: () => void) {
      jobs.delete(stop);
    },
  };
});

/** Admission and cleanup belong to the work owner, not to a caller waiting for the result. */
export const startForeignMethod = Effect.fnUntraced(function* <A, E>(
  owner: ForeignOwner,
  run: (signal: AbortSignal) => A | PromiseLike<A>,
  onError: (error: unknown) => E,
) {
  const lifetime = foreignLifetime(owner);
  const job = makeForeignJob<A>(owner, lifetime.signal, {
    handled() {
      owner.settled(stop);
    },
  });
  function stop(): void {
    if (job.poll() === undefined) lifetime.stop();
    job.discard();
  }
  yield* owner.admit(
    () => {
      job.begin(() => run(lifetime.signal));
      return Effect.void;
    },
    stop,
    Effect.suspend(() =>
      withinGrace(owner, job.settled).pipe(
        Effect.flatMap((outcome) =>
          Option.isNone(outcome) ? reportAbandoned(owner, lifetime.signal) : Effect.void,
        ),
      ),
    ),
  );
  return {
    settled: job.settled,
    result: job.observe(lifetime.stopped.pipe(Effect.andThen(Effect.interrupt)), onError),
  };
});

/** A single-consumer Stream. Its terminal only tells the iterator to stop; the owner joins it. */
export const startForeignStream = Effect.fnUntraced(function* <A, E>(
  owner: ForeignOwner,
  open: (signal: AbortSignal) => AsyncIterable<A> | PromiseLike<AsyncIterable<A>>,
  onError: (error: unknown) => E,
  lifetimeEnd: "stream" | "owner" = "stream",
) {
  const lifetime = foreignLifetime(owner);
  const returned = makeJob<unknown>((exit) => {
    if (Exit.isFailure(exit))
      owner.report({ kind: "close-failed", owner: owner.label, cause: Cause.squash(exit.cause) });
  });
  let next: ReturnType<typeof makeForeignJob<IteratorResult<A>>> | undefined;
  let returning = false;
  const opened = makeForeignJob<AsyncIterator<A>>(owner, lifetime.signal, {
    settled() {
      // The factory can resolve after the caller left, even after cleanup stopped waiting.
      if (lifetime.signal.aborted) closeIterator();
    },
  });

  function closeIterator(): void {
    const opening = opened.poll();
    if (opening === undefined || returning) return;
    returning = true;
    returned.begin(() => (Exit.isSuccess(opening) ? opening.value.return?.() : undefined));
  }
  function stop(): void {
    if (!lifetime.stop()) return;
    opened.discard();
    next?.discard();
    closeIterator();
  }
  const settled = lifetime.stopped.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.all([next?.settled ?? Effect.void, returned.settled], { concurrency: 2 }),
      ),
    ),
  );
  const cleanup = Effect.fnUntraced(function* () {
    const [pulled, closed] = yield* Effect.all(
      [withinGrace(owner, next?.settled ?? Effect.void), withinGrace(owner, returned.settled)],
      { concurrency: 2 },
    );
    if (Option.isNone(pulled) || Option.isNone(closed))
      yield* reportAbandoned(owner, lifetime.signal);
  });
  yield* owner.admit(
    () => {
      opened.begin(() => {
        const source = open(lifetime.signal);
        return Predicate.isPromiseLike(source) ? source.then(iteratorOf) : iteratorOf(source);
      });
      return Effect.void;
    },
    stop,
    cleanup(),
  );
  const iterator = yield* opened.observe(
    lifetime.stopped.pipe(Effect.andThen(Effect.interrupt)),
    onError,
  );

  const isStopped = () => owner.isRevoked() || lifetime.signal.aborted;
  const read = Effect.fnUntraced(function* () {
    if (isStopped()) return yield* Cause.done();
    const job = makeForeignJob<IteratorResult<A>>(owner, lifetime.signal);
    next = job;
    job.begin(() => iterator.next());
    const item = yield* job.observe(lifetime.stopped.pipe(Effect.andThen(Cause.done())), onError);
    if (isStopped() || item.done === true) return yield* Cause.done();
    return [item.value] as const;
  });
  let consumed = false;
  const stream = Stream.scoped(
    Stream.fromPull(
      Effect.gen(function* () {
        if (consumed) return yield* Effect.die("A foreign iterator can only be consumed once");
        consumed = true;
        // A Promise handler and its iterator share the enclosing invocation's signal.
        if (lifetimeEnd === "stream") yield* Effect.addFinalizer(() => Effect.sync(stop));
        return { pull: read() };
      }).pipe(Effect.map(({ pull }) => pull)),
    ),
  );
  return { stream, settled, returned: returned.settled };
});

/** Foreign refusals are typed; ordinary errors remain defects. */
export function awaitForeign<A>(owner: ForeignOwner, run: () => A | PromiseLike<A>) {
  return startForeignMethod(owner, run, (error) => error).pipe(
    Effect.flatMap(({ result }) => result),
    Effect.matchEffect({ onSuccess: Effect.succeed, onFailure: foreignFailure }),
  );
}

export function foreignFailure(error: unknown): Effect.Effect<never, Fault> {
  return isFault(error) ? Effect.fail(error) : Effect.die(error);
}

// -- Private helpers --

function iteratorOf<A>(source: AsyncIterable<A>): AsyncIterator<A> {
  return source[Symbol.asyncIterator]();
}

function makeForeignJob<A>(
  owner: ForeignOwner,
  signal: AbortSignal,
  hooks: { readonly settled?: () => void; readonly handled?: () => void } = {},
) {
  // A rejected result is still owned until it is handed off to the waiting fiber or reported.
  let disposition: "pending" | "delivered" | "discarded" = "pending";
  const job = makeJob<A>((exit) => {
    if (Exit.isSuccess(exit)) hooks.handled?.();
    else discardFailure(exit);
    hooks.settled?.();
  });
  return {
    ...job,
    discard() {
      const exit = job.poll();
      if (exit !== undefined) discardFailure(exit);
    },
    observe<Stop, E>(stop: Effect.Effect<never, Stop>, onError: (error: unknown) => E) {
      // Race the notifications, then hand off in the observing fiber, not a branch of the race.
      return Effect.raceFirst(stop, job.settled).pipe(
        Effect.flatMap((exit) => {
          discardFailure(exit);
          if (disposition === "discarded" || owner.isRevoked()) return Effect.interrupt;
          if (Exit.isFailure(exit) && disposition === "pending") {
            disposition = "delivered";
            hooks.handled?.();
          }
          return Effect.mapError(exit, onError);
        }),
      );
    },
  };

  function discardFailure(exit: Exit.Exit<A, unknown>): void {
    if (disposition !== "pending" || !reportLateFailure(owner, exit, signal)) return;
    disposition = "discarded";
    hooks.handled?.();
  }
}

function makeJob<A>(onComplete: (exit: Exit.Exit<A, unknown>) => void) {
  const latch = Deferred.makeUnsafe<Exit.Exit<A, unknown>>();
  let outcome: Exit.Exit<A, unknown> | undefined;
  function complete(exit: Exit.Exit<A, unknown>): void {
    if (outcome !== undefined) return;
    outcome = exit;
    onComplete(exit);
    Deferred.doneUnsafe(latch, Effect.succeed(exit));
  }
  return {
    complete,
    settled: Deferred.await(latch),
    poll: () => outcome,
    begin(run: () => A | PromiseLike<A>) {
      try {
        const result = run();
        if (!Predicate.isPromiseLike(result)) {
          complete(Exit.succeed(result));
          return;
        }
        void result.then(
          (value) => {
            complete(Exit.succeed(value));
          },
          (error: unknown) => {
            complete(Exit.fail(error));
          },
        );
      } catch (error) {
        complete(Exit.fail(error));
      }
    },
  };
}

// The operation or route owns the reason; Effect's scope signal carries no such reason.
function foreignLifetime(owner: ForeignOwnerOptions) {
  const controller = new AbortController();
  const stopped = Deferred.makeUnsafe<void>();
  return {
    signal: controller.signal,
    stopped: Deferred.await(stopped),
    stop() {
      if (controller.signal.aborted) return false;
      controller.abort(owner.reason());
      Deferred.doneUnsafe(stopped, Effect.void);
      return true;
    },
  };
}

function withinGrace<A>(owner: ForeignOwner, wait: Effect.Effect<A>) {
  // Scope finalizers are masked; only the bounded wait can be interrupted.
  return owner.remainingGrace.pipe(
    Effect.flatMap((duration) => wait.pipe(Effect.interruptible, Effect.timeoutOption(duration))),
  );
}

function reportAbandoned(owner: ForeignOwnerOptions, signal: AbortSignal) {
  return Effect.sync(() => {
    owner.report({ kind: "abandoned", owner: owner.label, cause: signal.reason });
  });
}

function reportLateFailure<A>(
  owner: ForeignOwner,
  exit: Exit.Exit<A, unknown>,
  signal: AbortSignal,
) {
  if (Exit.isSuccess(exit)) return false;
  const revoked = owner.revocation?.();
  if (revoked === undefined && !signal.aborted && !owner.isRevoked()) return false;
  const cause = Cause.squash(exit.cause);
  const reason: unknown =
    revoked !== undefined ? revoked.reason : signal.aborted ? signal.reason : owner.reason();
  if (cause !== reason) owner.report({ kind: "late-failed", owner: owner.label, cause });
  return true;
}

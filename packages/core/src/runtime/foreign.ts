import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const graceNanos = 2_000_000_000n;

interface ForeignOwnerOptions {
  readonly label: string;
  readonly remainingGrace: Effect.Effect<Duration.Duration>;
  readonly report: (failure: ForeignCleanupFailure) => Effect.Effect<void>;
  readonly reason: () => unknown;
}

interface ForeignCleanupFailure {
  readonly owner: string;
  readonly cause: unknown;
  readonly kind: "abandoned" | "close-failed";
}

/** Share one budget across all foreign work stopped in the same revocation wave. */
export const makeForeignGrace = Effect.sync(() => {
  let deadline: bigint | undefined;
  const remainingGrace = Clock.monotonicTimeNanos.pipe(
    Effect.map((now) => {
      deadline ??= now + graceNanos;
      return Duration.nanos(deadline > now ? deadline - now : 0n);
    }),
  );
  return { remainingGrace };
});

type ForeignOwner = Effect.Success<ReturnType<typeof makeForeignOwner>>;

/** One admission and revocation barrier for all foreign work held by this owner. */
export const makeForeignOwner = Effect.fnUntraced(function* (options: ForeignOwnerOptions) {
  const scope = yield* Effect.scope;
  const drain = yield* Scope.make();
  const revokers = new Set<() => void>();
  let revoked = false;

  function isRevoked(): boolean {
    const { _tag: status } = scope.state;
    return revoked || status === "Closed";
  }

  function revoke(): void {
    if (revoked) return;
    revoked = true;
    for (const stop of revokers) stop();
    revokers.clear();
  }

  yield* Scope.addFinalizerExit(scope, (exit) =>
    Effect.sync(revoke).pipe(Effect.andThen(Scope.close(drain, exit))),
  );

  const admit = Effect.fnUntraced(function* <A, E>(
    start: () => Effect.Effect<A, E>,
    stop: () => void,
    cleanup: Effect.Effect<void>,
  ) {
    if (isRevoked()) return yield* Effect.interrupt;
    yield* Scope.addFinalizer(drain, cleanup);
    // Check admission, register revocation and enter foreign work in one synchronous step.
    return yield* Effect.suspend(() => {
      if (isRevoked()) return Effect.interrupt;
      revokers.add(stop);
      return start();
    });
  });
  return { ...options, admit, isRevoked, revoke };
});

/** Admission and cleanup belong to the work owner, not to a caller waiting for the result. */
export const startForeignMethod = Effect.fnUntraced(function* <A, E>(
  owner: ForeignOwner,
  run: (signal: AbortSignal) => PromiseLike<A>,
  onError: (error: unknown) => E,
) {
  const lifetime = foreignLifetime(owner);
  const job = makeJob<A>();
  let started = false;
  yield* owner.admit(
    () => {
      started = true;
      job.begin(() => run(lifetime.signal));
      return Effect.void;
    },
    () => {
      if (job.poll() === undefined) lifetime.stop();
    },
    Effect.suspend(() => {
      if (!started || job.poll() !== undefined) return Effect.void;
      return withinGrace(owner, job.settled).pipe(
        Effect.flatMap((outcome) =>
          Option.isNone(outcome) ? reportAbandoned(owner, lifetime.signal) : Effect.void,
        ),
      );
    }),
  );
  return {
    settled: job.settled,
    result: Effect.raceFirst(
      lifetime.stopped.pipe(Effect.andThen(Effect.interrupt)),
      job.settled.pipe(
        Effect.flatMap((exit) =>
          owner.isRevoked() ? Effect.interrupt : Effect.mapError(exit, onError),
        ),
      ),
    ),
  };
});

/** A single-consumer Stream. Its terminal only tells the iterator to stop; the owner joins it. */
export const startForeignStream = Effect.fnUntraced(function* <A, E>(
  owner: ForeignOwner,
  open: (signal: AbortSignal) => AsyncIterable<A>,
  onError: (error: unknown) => E,
) {
  const lifetime = foreignLifetime(owner);
  const returned = makeJob<unknown>();
  let next: ReturnType<typeof makeJob<IteratorResult<A>>> | undefined;
  let started = false;
  let opening = false;
  let iterator: AsyncIterator<A> | undefined;

  function closeIterator(): void {
    // Keep the latch pending if open() reentered the owner and requested stop.
    if (opening) return;
    try {
      const work = iterator?.return?.();
      if (work === undefined) returned.complete(Exit.void);
      else returned.begin(() => work);
    } catch (error) {
      returned.complete(Exit.fail(error));
    }
  }
  function stop(): void {
    if (lifetime.stop()) closeIterator();
  }
  const settled = lifetime.stopped.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.all([next?.settled ?? Effect.void, returned.settled], { concurrency: 2 }),
      ),
    ),
  );
  const cleanup = Effect.fnUntraced(function* () {
    if (!started) return;
    const [pulled, closed] = yield* Effect.all(
      [
        withinGrace(owner, next?.settled ?? Effect.void),
        withinGrace(owner, returned.settled).pipe(
          Effect.tap(() => {
            // Snapshot the close outcome even if next() has not settled and never will.
            const exit = returned.poll();
            return exit !== undefined && Exit.isFailure(exit)
              ? owner.report({
                  kind: "close-failed",
                  owner: owner.label,
                  cause: Cause.squash(exit.cause),
                })
              : Effect.void;
          }),
        ),
      ],
      { concurrency: 2 },
    );
    if (Option.isNone(pulled) || Option.isNone(closed))
      yield* reportAbandoned(owner, lifetime.signal);
  });
  const opened = yield* owner.admit(
    () => {
      started = true;
      opening = true;
      try {
        iterator = open(lifetime.signal)[Symbol.asyncIterator]();
        return Effect.succeed(iterator);
      } catch (error) {
        return Effect.fail(onError(error));
      } finally {
        opening = false;
        if (lifetime.signal.aborted) closeIterator();
      }
    },
    stop,
    cleanup(),
  );

  const isStopped = () => owner.isRevoked() || lifetime.signal.aborted;
  const read = Effect.fnUntraced(function* () {
    if (isStopped()) return yield* Cause.done();
    const job = makeJob<IteratorResult<A>>();
    next = job;
    job.begin(() => opened.next());
    const exit = yield* Effect.raceFirst(
      lifetime.stopped.pipe(Effect.andThen(Cause.done())),
      job.settled,
    );
    if (isStopped()) return yield* Cause.done();
    const item = yield* Effect.mapError(exit, onError);
    if (isStopped() || item.done === true) return yield* Cause.done();
    return [item.value] as const;
  });
  let consumed = false;
  const stream = Stream.scoped(
    Stream.fromPull(
      Effect.gen(function* () {
        if (consumed) return yield* Effect.die("A foreign iterator can only be consumed once");
        consumed = true;
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        return { pull: read() };
      }).pipe(Effect.map(({ pull }) => pull)),
    ),
  );
  return { stream, settled, returned: returned.settled };
});

// -- Private helpers --

function makeJob<A>() {
  const latch = Deferred.makeUnsafe<Exit.Exit<A, unknown>>();
  let outcome: Exit.Exit<A, unknown> | undefined;
  function complete(exit: Exit.Exit<A, unknown>): void {
    if (outcome !== undefined) return;
    outcome = exit;
    Deferred.doneUnsafe(latch, Effect.succeed(exit));
  }
  return {
    complete,
    settled: Deferred.await(latch),
    poll: () => outcome,
    begin(run: () => PromiseLike<A>) {
      try {
        void run().then(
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

function withinGrace<A>(owner: ForeignOwnerOptions, wait: Effect.Effect<A>) {
  // Scope finalizers are masked; only the bounded wait can be interrupted.
  return owner.remainingGrace.pipe(
    Effect.flatMap((duration) => wait.pipe(Effect.interruptible, Effect.timeoutOption(duration))),
  );
}

function reportAbandoned(owner: ForeignOwnerOptions, signal: AbortSignal) {
  return owner.report({ kind: "abandoned", owner: owner.label, cause: signal.reason });
}

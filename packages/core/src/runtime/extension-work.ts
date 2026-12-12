import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";

import type { Fault } from "../core/json.ts";
import { attemptFault, failureValue } from "./effect-bridge.ts";
import type { ExtensionStop } from "./extension-stop.ts";
import { awaitForeign, makeForeignOwner } from "./foreign.ts";
import { enterProjectedPromise, type ServiceProjection } from "./service-projection.ts";
import type { ReadTx, Settled, Tx } from "./transaction.ts";

/** What lake-owner code gets: none of the extension's authority, and no store access after stop. */
export interface Host {
  /** Aborts, with the reason, when the lake stops. */
  readonly signal: AbortSignal;
  read<A>(body: (tx: ReadTx) => A & Settled<A>): A;
  write<A>(body: (tx: Tx) => A & Settled<A>): A;
}

/** How a callback ended. One that a stop cut short has no outcome, so nothing is recorded. */
export type Outcome<A> =
  | { readonly kind: "returned"; readonly value: A }
  | { readonly kind: "threw"; readonly error: unknown };

export interface Callback<A, Run> {
  readonly label: string;
  readonly run: (host: Host) => Run;
  /**
   * Records an outcome reached before the lake stopped, once, in one synchronous transaction.
   * A throw rolls back; so does returning a promise, which is refused.
   */
  readonly settle: (tx: Tx, outcome: Outcome<A>) => undefined;
}

/** The Promise face's view of the same work owner. */
export interface WorkAccess {
  readonly stop: ExtensionStop;
  readonly host: Host;
  /** The current Promise caller's lifetime, if any; lake-owned work's ends with the stop. */
  callerSignal(): AbortSignal | null;
  /** Make, in the current scope, a runner for event listeners: foreign work the lake owns. */
  readonly listeners: Effect.Effect<
    (run: () => void | PromiseLike<void>) => Effect.Effect<void, Fault>,
    never,
    Scope.Scope
  >;
  background(
    label: string,
    run: (host: Host) => void | PromiseLike<void>,
  ): Effect.Effect<void, Fault>;
}

export const workAccess = Symbol.for("@botlake/core/work-access/v1");

const workFence = Context.Reference<() => void>("@botlake/core/background", {
  defaultValue: () => () => {},
});

/** Refuses a native write or emit from lake-owned work once its extension has stopped. */
export function checkWork(): void {
  Fiber.getCurrent()?.getRef(workFence)();
}

/**
 * Background Effects are interrupted when the extension stops. Callbacks and foreign work
 * are told through `host.signal` and awaited, so their outcome is always seen: a late one
 * is refused and reported. Shutdown bounds the join and reports what it abandons.
 */
export const makeExtensionWork = Effect.fnUntraced(function* (
  name: string,
  stop: ExtensionStop,
  store: {
    write<A>(body: (tx: Tx) => A): A;
    readonly host: { read<A>(body: (tx: ReadTx) => A): A; write<A>(body: (tx: Tx) => A): A };
    report(this: void, error: unknown): void;
  },
  projections: Pick<ServiceProjection, "scoped" | "callerSignal">,
) {
  // Once abandoned, never join this scope again as part of extension finalization.
  const scope = yield* Scope.make();
  const interruptible = yield* Scope.provide(scope)(FiberSet.make());
  const awaited = yield* Scope.provide(scope)(FiberSet.make());
  const labels = new WeakMap<Fiber.Fiber<unknown, unknown>, string>();
  stop.signal.addEventListener(
    "abort",
    () => {
      for (const fiber of interruptible) fiber.interruptUnsafe();
    },
    { once: true },
  );

  const host: Host = {
    signal: stop.signal,
    read(body) {
      stop.check();
      return store.host.read(body);
    },
    write(body) {
      stop.check();
      return store.host.write(body);
    },
  };

  function fork<A, E>(fibers: FiberSet.FiberSet, label: string, work: Effect.Effect<A, E>) {
    return stop.admit.pipe(
      Effect.andThen(
        FiberSet.run(fibers, lakeOwned(label, Effect.provideService(work, workFence, stop.check)), {
          startImmediately: false,
        }),
      ),
      Effect.tap((fiber) =>
        Effect.sync(() => {
          labels.set(fiber, label);
        }),
      ),
    );
  }

  /** A failure is reported unless it is the stop itself. */
  function observe(action: string) {
    return Effect.catchCause((cause: Cause.Cause<unknown>) => {
      const error = failureValue(cause);
      return Cause.hasInterruptsOnly(cause) || error === stop.reason
        ? Effect.void
        : Effect.sync(() => {
            report(action, error);
          });
    });
  }

  function report(action: string, cause: unknown): void {
    store.report(Object.assign(new Error(action, { cause }), { owner: name, action }));
  }

  /**
   * The work is the lake's, not its starter's: it gets its own service caller, which ends with
   * the extension's stop rather than with the request that started it.
   */
  function lakeOwned<A, E, R>(label: string, work: Effect.Effect<A, E, R>) {
    const control = {
      label,
      reason: () => (stop.signal.aborted ? stop.reason : undefined),
      report: store.report,
    };
    return projections.scoped(control, work, undefined, stop.signal);
  }

  /** Call code the lake owns as its own caller, and wait for what it returns. */
  function owned<A, E>(run: () => A | PromiseLike<A> | Effect.Effect<A, E>) {
    return enterProjectedPromise().pipe(
      Effect.flatMap((enter): Effect.Effect<A, E | Cause.UnknownError> => {
        const value = enter(run);
        if (Effect.isEffect(value)) return value;
        return Predicate.isPromiseLike(value)
          ? Effect.tryPromise((_signal) => value)
          : Effect.succeed(value);
      }),
    );
  }

  function background(label: string, work: Effect.Effect<void, Fault>) {
    const action = `${name} background ${label}`;
    // Admitted just before stop interrupted the set, but started after it: never begin.
    const started = Effect.suspend(() => (stop.signal.aborted ? Effect.interrupt : work));
    return Effect.asVoid(fork(interruptible, action, started.pipe(observe(action))));
  }

  function callback<A>({
    label,
    run,
    settle,
  }: Callback<A, A | PromiseLike<A> | Effect.Effect<A, unknown>>) {
    const action = `${name} callback ${label}`;
    const recorded = Effect.exit(owned(() => run(host))).pipe(
      Effect.flatMap((exit) => record(exit)),
      Effect.onError((cause) =>
        Effect.sync(() => {
          report(`${action} settlement`, failureValue(cause));
        }),
      ),
    );
    // The caller may leave; the work stays the lake's. A stop releases a caller still waiting.
    return fork(awaited, action, recorded).pipe(
      Effect.flatMap((fiber) => Effect.raceFirst(Fiber.join(fiber), stop.stopped)),
    );

    function record(exit: Exit.Exit<A, unknown>) {
      // One that a stop cut short has no outcome. Callbacks are never interrupted, so this is
      // only the work scope closing after shutdown gave up on it.
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
      const result: Outcome<A> = Exit.isSuccess(exit)
        ? { kind: "returned", value: exit.value }
        : { kind: "threw", error: failureValue(exit.cause) };
      // The stop check and the settlement are one synchronous step, run as the lake like `run`.
      return enterProjectedPromise().pipe(
        Effect.flatMap((enter) =>
          attemptFault(() => {
            // JavaScript can still pass an async settle: hand its return to the transaction,
            // which refuses a promise and rolls back.
            const settled: (tx: Tx, outcome: Outcome<A>) => unknown = settle;
            if (!stop.signal.aborted) enter(() => store.write((tx) => settled(tx, result)));
            else if (result.kind === "returned" || result.error !== stop.reason) {
              report(`${action}: late outcome was not settled`, result);
            }
          }),
        ),
      );
    }
  }

  return {
    name: `${name} work`,
    background,
    callback,
    [workAccess]: {
      stop,
      host,
      callerSignal: projections.callerSignal,
      listeners: makeForeignOwner({
        label: name,
        reason: () => stop.reason,
        stop: stop.signal,
        report: ({ owner, kind, cause }) => {
          store.report(new Error(`${owner}: foreign work ${kind}`, { cause }));
        },
      }).pipe(
        Effect.map(
          (owner) => (run: () => void | PromiseLike<void>) =>
            enterProjectedPromise().pipe(
              Effect.flatMap((enter) => awaitForeign(owner, () => enter(run))),
            ),
        ),
      ),
      background(label, run) {
        const action = `${name} background ${label}`;
        return Effect.asVoid(fork(awaited, action, owned(() => run(host)).pipe(observe(action))));
      },
    } satisfies WorkAccess,
    join: FiberSet.awaitEmpty(interruptible).pipe(
      Effect.andThen(FiberSet.awaitEmpty(awaited)),
      Effect.andThen(Scope.close(scope, Exit.void)),
    ),
    abandon: () =>
      [...interruptible, ...awaited].map(
        (fiber) => new Error(`Shutdown abandoned ${labels.get(fiber) ?? name}`),
      ),
  };
});

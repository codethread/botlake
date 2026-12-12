import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Fault } from "../core/json.ts";
import type { Context as LegacyContext } from "./context.ts";
import {
  attemptFault,
  observeUntilAbort,
  runSignalledLakeEffect,
  streamAsIterable,
} from "./effect-bridge.ts";
import {
  foreignFailure,
  makeForeignOwner,
  startForeignMethod,
  startForeignStream,
} from "./foreign.ts";
import {
  invocationSignal,
  promiseServiceCaller,
  enterPromiseServiceCaller,
  type PromiseInvocations,
} from "./invocation-interop.ts";
import type { InvocationControl, LostWork } from "./operations.ts";

type Plain<A> = [LostWork<A>] extends [never]
  ? unknown
  : "Projected results cannot contain deferred work";

/** The provider's bridge for exposing a Promise face. */
export interface PromiseProjection {
  toPromise<A>(
    run: (call: NativeProjection) => Effect.Effect<A, Fault> & NoInfer<Plain<A>>,
  ): Promise<A>;
  /** Leave resource Scope in the stream's requirements: Core publishes its terminal before closing
   * that scope. Do not use Stream.scoped or ensuring for the bridge's provider cleanup. */
  toIterable<A>(
    open: (call: NativeProjection) => Stream.Stream<A, Fault, Scope.Scope> & NoInfer<Plain<A>>,
  ): AsyncIterable<A>;
}

/** The native consumer's bridge for calling a foreign API. */
export interface NativeProjection {
  fromPromise<A>(
    run: (signal: AbortSignal, call: PromiseProjection) => (A | PromiseLike<A>) & NoInfer<Plain<A>>,
  ): Effect.Effect<A, Fault>;
  fromIterable<A>(
    open: (
      signal: AbortSignal,
      call: PromiseProjection,
    ) => (AsyncIterable<A> | PromiseLike<AsyncIterable<A>>) & NoInfer<Plain<A>>,
  ): Stream.Stream<A, Fault>;
}

interface Caller {
  readonly lake: object;
  readonly env: LegacyContext["env"];
  readonly request: object;
  readonly control: InvocationControl;
  readonly signal: AbortSignal;
  check(): void;
  enter<A>(this: void, context: Context.Context<never>, run: () => A): A;
}

export interface PromiseServiceCaller {
  readonly caller: Caller;
  readonly context: Context.Context<never>;
}

const effectCaller = Context.Reference<Caller | null>("@botlake/core/service-caller", {
  defaultValue: () => null,
});

/** One admission seam per lake; both directions carry the same caller, including nested callbacks. */
export function createServiceProjection(
  environment: PromiseInvocations,
  inTransaction: () => boolean,
) {
  const { lake, defaults } = environment;
  const admitted = new Map<Deferred.Deferred<void>, string>();
  const drained = new Fault("drained", "Lake stopped service projections");
  const membership = invocationSignal(() => drained);
  const transient = invocationSignal(() => drained);
  const released = new Fault("lifecycle", "The service caller's scope has been released");

  function reason(control: InvocationControl): unknown {
    const recorded = control.revocation?.();
    return recorded === undefined ? (control.reason() ?? released) : recorded.reason;
  }

  function caller(control: InvocationControl, env = defaults, owner = membership.signal) {
    const lifetime = invocationSignal(() => reason(control));
    const signal = AbortSignal.any([lifetime.signal, owner]);
    const current: Caller = {
      lake,
      env,
      request: {},
      control,
      signal,
      check() {
        const currentReason = control.reason();
        if (control.revocation?.() !== undefined || currentReason !== undefined) lifetime.revoke();
        signal.throwIfAborted();
      },
      enter(context, run) {
        return enterPromiseServiceCaller({ caller: current, context }, run);
      },
    };
    return {
      revoke: lifetime.revoke,
      provide: <A, E, R>(work: Effect.Effect<A, E, R>) =>
        Effect.provideService(work, effectCaller, current),
      enter: <A>(run: () => A) => current.enter(Context.empty(), run),
    };
  }

  function assertCaller(
    current: Caller | null | undefined,
    bound?: Caller,
  ): asserts current is Caller {
    if (current?.lake !== lake || (bound !== undefined && current.request !== bound.request))
      throw new Fault("lifecycle", "Service projection requires its active caller in this lake");
  }

  function requireCaller(current: Caller | null | undefined, bound?: Caller) {
    assertCaller(current, bound);
    if (bound !== current) bound?.check();
    current.check();
    return current;
  }

  function outsideTransaction() {
    if (inTransaction())
      throw new Fault("transaction", "Cannot run async service work in a graph transaction");
  }

  function promiseScope(bound?: Caller) {
    outsideTransaction();
    const js = promiseServiceCaller();
    if (js === undefined)
      throw new Fault("lifecycle", "Service projection requires its active caller in this lake");
    requireCaller(js.caller, bound);
    return js;
  }

  function track<A>(label: string, start: () => Promise<A>): Promise<A> {
    const done = Deferred.makeUnsafe<void>();
    // Native effects can start synchronously and reenter shutdown. Enrol before starting them.
    admitted.set(done, label);
    return start().finally(() => {
      admitted.delete(done);
      Deferred.doneUnsafe(done, Effect.void);
    });
  }

  function toPromiseFace(bound?: Caller): PromiseProjection {
    return {
      toPromise(run) {
        const { caller: current, context } = promiseScope(bound);
        const pending = track(`projected method for ${current.control.label}`, () =>
          runSignalledLakeEffect(
            Effect.suspend(() => run(toNativeFace(current))).pipe(
              Effect.provideService(effectCaller, current),
            ),
            current.signal,
            context,
          ),
        );
        return observeUntilAbort(current.signal, pending, (cause) => {
          current.control.report(
            new Error(`${current.control.label}: projected method failed after revocation`, {
              cause,
            }),
          );
        }).then((value) => {
          current.check();
          return value;
        });
      },
      toIterable(open) {
        const { caller: current, context } = promiseScope(bound);
        return streamAsIterable(
          Stream.suspend(() => open(toNativeFace(current))).pipe(
            Stream.provideService(effectCaller, current),
          ),
          current.signal,
          {
            context,
            checkPull() {
              promiseScope(current);
            },
            checkReturn() {
              assertCaller(promiseServiceCaller()?.caller, current);
              outsideTransaction();
            },
            track(start) {
              return track(`projected stream for ${current.control.label}`, start).catch(
                (cause: unknown) => {
                  current.control.report(
                    new Error(`${current.control.label}: projected stream cleanup failed`, {
                      cause,
                    }),
                  );
                },
              );
            },
            latePullFailure(cause) {
              current.control.report(
                new Error(
                  `${current.control.label}: projected stream pull failed after revocation`,
                  { cause },
                ),
              );
            },
          },
        );
      },
    };
  }

  function toNativeFace(bound?: Caller): NativeProjection {
    return {
      fromPromise: (run) =>
        Effect.scoped(
          Effect.gen(function* () {
            const calling = yield* effectCaller;
            const current = yield* attemptFault(() => {
              outsideTransaction();
              return requireCaller(calling, bound);
            });
            const call = yield* enterForeign(current);
            const result = yield* startForeignMethod(
              call.owner,
              (signal) => call.enter(signal, run),
              (error) => error,
            );
            return yield* result.result.pipe(
              Effect.matchEffect({ onFailure: foreignFailure, onSuccess: Effect.succeed }),
            );
          }),
        ),
      fromIterable: <A>(
        open: (
          signal: AbortSignal,
          call: PromiseProjection,
        ) => AsyncIterable<A> | PromiseLike<AsyncIterable<A>>,
      ) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const calling = yield* effectCaller;
            const current = yield* attemptFault(() => {
              outsideTransaction();
              return requireCaller(calling, bound);
            });
            const call = yield* enterForeign(current);
            const { stream } = yield* startForeignStream(
              call.owner,
              (signal) =>
                call.enter(signal, (scopedSignal, scopedBridge) => {
                  const source = open(scopedSignal, scopedBridge);
                  const wrap = (items: AsyncIterable<A>) =>
                    asyncIteratorContext(items, (run) => call.enter(signal, run));
                  return Predicate.isPromiseLike(source) ? source.then(wrap) : wrap(source);
                }),
              (error) => error,
            ).pipe(Effect.matchEffect({ onFailure: foreignFailure, onSuccess: Effect.succeed }));
            return stream.pipe(Stream.catch((error) => Stream.fromEffect(foreignFailure(error))));
          }),
        ),
    };
  }

  const enterForeign = Effect.fnUntraced(function* (parent: Caller) {
    const context = yield* Effect.context();
    const { control } = parent;
    const owner = yield* makeForeignOwner({
      ...control,
      report({ owner: label, kind, cause }) {
        control.report(new Error(`${label}: projected work ${kind}`, { cause }));
      },
    });
    parent.signal.addEventListener("abort", owner.revoke, { once: true });
    const lease = invocationSignal(() => reason(control));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lease.revoke();
        parent.signal.removeEventListener("abort", owner.revoke);
      }),
    );
    return {
      owner,
      enter<A>(
        foreignSignal: AbortSignal,
        run: (signal: AbortSignal, call: PromiseProjection) => A,
      ): A {
        const signal = AbortSignal.any([foreignSignal, parent.signal, lease.signal]);
        const current: Caller = {
          ...parent,
          signal,
          enter(services, action) {
            return enterPromiseServiceCaller({ caller: current, context: services }, action);
          },
          check() {
            parent.check();
            signal.throwIfAborted();
          },
        };
        return current.enter(context, () => run(signal, toPromiseFace(current)));
      },
    };
  });

  function scoped<A, E, R>(
    control: InvocationControl,
    work: Effect.Effect<A, E, R>,
    env = defaults,
    owner = transient.signal,
  ) {
    return Effect.suspend(() => {
      // Legacy store delivery can still run already-queued observers during shutdown. Their
      // original callback remains valid, but its projection caller is already revoked.
      const scope = caller(control, env, owner);
      return scope.provide(work).pipe(Effect.ensuring(Effect.sync(scope.revoke)));
    });
  }

  return {
    native: toNativeFace(),
    promise: toPromiseFace(),
    revokeLake: membership.revoke,
    drain: {
      name: "projected service work",
      join: Effect.suspend(() =>
        Effect.forEach(admitted.keys(), Deferred.await, { concurrency: 1, discard: true }),
      ),
      abandon: () =>
        [...admitted.values()].map((label) => new Error(`Shutdown abandoned ${label}`)),
    },
    data<A>(run: () => A) {
      return effectCaller.pipe(
        Effect.flatMap((current) =>
          attemptFault(() => {
            if (current !== null) requireCaller(current);
            return run();
          }),
        ),
      );
    },
    caller,
    scoped,
    revokeTransient: transient.revoke,
    checkCaller(this: void) {
      const calling = promiseServiceCaller()?.caller;
      if (calling !== undefined) requireCaller(calling);
    },
    /** The current Promise caller's lifetime in this lake, if any. */
    callerSignal(this: void): AbortSignal | null {
      const calling = promiseServiceCaller()?.caller;
      return calling?.lake === lake ? calling.signal : null;
    },
  };
}

/** Enter Promise code using the request scope already held by the operation or observer. */
export const enterProjectedPromise = Effect.fnUntraced(function* () {
  const caller = yield* effectCaller;
  const context = yield* Effect.context();
  if (caller === null)
    return yield* Effect.die(new Error("Promise work has no service caller scope"));
  return <A>(run: () => A): A => caller.enter(context, run);
});

export type ServiceProjection = ReturnType<typeof createServiceProjection>;

// A foreign iterator resumes in the same caller even when demand arrives from another stack.
export function asyncIteratorContext<A>(
  source: AsyncIterable<A>,
  enter: <R>(run: () => R) => R,
): AsyncIterable<A> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = enter(() => source[Symbol.asyncIterator]());
      const close = iterator.return?.bind(iterator);
      return {
        next: () => enter(() => iterator.next()),
        ...(close === undefined ? {} : { return: () => enter(close) }),
      };
    },
  };
}

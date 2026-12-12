import { AsyncLocalStorage } from "node:async_hooks";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import { Fault } from "../core/json.ts";
import type { Context as LegacyContext } from "./context.ts";
import { failureValue, runLakeEffect } from "./effect-bridge.ts";
import { enterProjectedPromise, type PromiseServiceCaller } from "./service-projection.ts";
import { foreignGraceNanos } from "./shutdown-budget.ts";

type PromiseInvocation =
  | { readonly kind: "environment"; readonly lake: object; readonly env: LegacyContext["env"] }
  | { readonly kind: "service"; readonly service: PromiseServiceCaller };

// A nested invocation shadows the entire Promise context, not just the legacy environment.
const invocations = new AsyncLocalStorage<PromiseInvocation>();

export type PromiseInvocations = ReturnType<typeof promiseInvocations>;
export function promiseInvocations(defaults: LegacyContext["env"]) {
  const lake = {};
  return {
    lake,
    defaults,
    getStore() {
      const current = invocations.getStore();
      if (current === undefined) return;
      const caller = current.kind === "service" ? current.service.caller : current;
      return caller.lake === lake ? caller.env : undefined;
    },
    run<A>(env: LegacyContext["env"], run: () => A) {
      return invocations.run({ kind: "environment", lake, env }, run);
    },
  };
}

export function promiseServiceCaller(): PromiseServiceCaller | undefined {
  const current = invocations.getStore();
  return current?.kind === "service" ? current.service : undefined;
}

export function enterPromiseServiceCaller<A>(service: PromiseServiceCaller, run: () => A): A {
  return invocations.run({ kind: "service", service }, run);
}

type ObserverScope = (work: Effect.Effect<void, unknown>) => Effect.Effect<void, unknown>;
const observerScope = Context.Reference<ObserverScope | null>(
  "@botlake/core/legacy-observer-scope",
  {
    defaultValue: () => null,
  },
);

/** A subscriber owns a new caller; only the emitting request's environment is carried forward. */
export function captureLegacyObserverEnv(
  env: PromiseInvocations,
  action: Effect.Effect<void>,
  scoped: (
    env: LegacyContext["env"],
    work: Effect.Effect<void, unknown>,
  ) => Effect.Effect<void, unknown>,
) {
  const captured = env.getStore() ?? env.defaults;
  return Effect.provideService(action, observerScope, (work) => scoped(captured, work));
}

/** Legacy observers may return a foreign promise with no cancellation protocol. */
export function legacyObserver(run: () => unknown, report: (error: unknown) => void) {
  const work = Effect.gen(function* () {
    const enter = yield* enterProjectedPromise();
    const value = enter(run);
    if (Effect.isEffect(value))
      return yield* Effect.die(new TypeError("Legacy observer returned an Effect"));
    if (Predicate.isPromiseLike(value)) yield* Effect.tryPromise((_signal) => value);
  });
  return observerScope.pipe(
    Effect.flatMap((scope) =>
      scope === null ? Effect.die(new Error("Legacy observer has no delivery scope")) : scope(work),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            report(failureValue(cause));
          }),
    ),
  );
}

/** AbortSignal edge for a lifetime that publishes its reason before revocation. */
export function invocationSignal(reason: () => unknown) {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    revoke(this: void) {
      controller.abort(reason());
    },
  };
}

/** Existing Promise facades use ordinary JS settlement when no Effect is involved. */
export function stoppedRuntime(): Promise<void> {
  return Promise.resolve();
}

export function unavailableProcess(): Promise<never> {
  return Promise.reject(new Fault("process", "Botlake custody is unavailable"));
}

export function unavailablePeer(): Promise<never> {
  return Promise.reject(new Fault("peer", "Peer routing is unavailable"));
}

/** Public Runtime.invoke still returns a held, single-consumer AsyncIterable. */
export function invocationIterable(
  next: Effect.Effect<IteratorResult<unknown>, unknown>,
  close: () => void,
): AsyncIterableIterator<unknown> {
  async function* read(): AsyncGenerator<unknown, void> {
    for (;;) {
      const item = await runLakeEffect(next);
      if (item.done === true) return;
      yield item.value;
    }
  }
  const reader = read();
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => reader.next(),
    return() {
      close();
      return reader.return();
    },
  };
}

interface LegacyStreamLifetime {
  enter<A>(this: void, run: () => A): A;
  readonly signal: AbortSignal;
  checkTime(): void;
  deadlineFault(): Error | undefined;
  close(): void;
  readonly label: string;
  report(error: unknown): void;
}

/** Preserve the legacy iterator's Promise ordering, including a won item on disconnect. */
export function legacyStream(source: AsyncIterable<unknown>, lifetime: LegacyStreamLifetime) {
  const { enter, signal } = lifetime;
  const iterator = enter(() => source[Symbol.asyncIterator]());
  let next: Promise<IteratorResult<unknown>> | undefined;

  if (signal.aborted) scheduleCleanup();
  else signal.addEventListener("abort", scheduleCleanup, { once: true });
  const reader = read();
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => reader.next(),
    return() {
      // Revoke the facade read; foreign return is scheduled separately from the terminal.
      lifetime.close();
      return reader.return();
    },
  };

  async function* read(): AsyncGenerator<unknown, void> {
    try {
      for (;;) {
        lifetime.checkTime();
        if (signal.aborted) throw disconnected(signal.reason);
        const exit = await pull();
        lifetime.checkTime();
        const deadline = lifetime.deadlineFault();
        if (deadline !== undefined) throw deadline;
        if (Exit.isFailure(exit)) throw failureValue(exit.cause);
        const item = exit.value;
        if (item.done === true) return;
        yield item.value;
      }
    } finally {
      // EOF and failures settle this read; user return() is a separate, bounded operation.
      lifetime.close();
    }
  }

  function pull(): Promise<Exit.Exit<IteratorResult<unknown>, unknown>> {
    return new Promise((resolve) => {
      const abort = () => {
        resolve(Exit.fail(disconnected(signal.reason)));
      };
      const remove = () => {
        signal.removeEventListener("abort", abort);
      };
      // An already won item keeps its Promise ordering. Keep only this pull's listener.
      next = enter(() => iterator.next());
      void next.then(
        (item) => {
          remove();
          next = undefined;
          resolve(Exit.succeed(item));
        },
        (cause: unknown) => {
          remove();
          next = undefined;
          resolve(Exit.fail(cause));
        },
      );
      if (signal.aborted) void Promise.resolve().then(abort);
      else signal.addEventListener("abort", abort, { once: true });
    });
  }

  function scheduleCleanup(): void {
    // An abort can be synchronous inside next(). Let the pull be installed and let the
    // caller observe its answer before entering foreign return().
    void runLakeEffect(Effect.yieldNow).then(startCleanup);
  }

  function startCleanup(): void {
    const pending = next;
    const returned = async () => {
      try {
        await enter(() => iterator.return?.());
      } catch (error) {
        lifetime.report(error);
      }
    };
    // Stop waiting after the grace, not the foreign JS. An eventual next() cannot publish.
    const wait = Effect.all(
      [
        pending === undefined
          ? Effect.void
          : Effect.ignore(Effect.tryPromise((_signal) => pending)),
        Effect.ignore(Effect.tryPromise((_signal) => returned())),
      ],
      { concurrency: 2 },
    );
    void runLakeEffect(
      wait.pipe(
        Effect.timeoutOption(Duration.nanos(foreignGraceNanos)),
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (Option.isNone(outcome)) {
              const kind = lifetime.deadlineFault() === undefined ? "Cancellation" : "Deadline";
              lifetime.report(
                new Error(`${kind} abandoned ${lifetime.label}`, { cause: signal.reason }),
              );
            }
          }),
        ),
      ),
    );
  }
}

export function disconnected(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Fault("cancelled", "Invocation aborted", String(reason));
}

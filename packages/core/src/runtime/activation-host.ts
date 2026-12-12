import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Scope from "effect/Scope";

import { orderExtensions } from "./activation-registry.ts";
import type { Context, Extension, Resource } from "./context.ts";
import { failureValue, failureValues } from "./effect-bridge.ts";
import type { StoreLake } from "./extension-definition.ts";
import { operationRegistrars, type NativeOperation } from "./operations.ts";
import { makeShutdownBudget } from "./shutdown-budget.ts";

interface LakeLifecycle {
  readonly context: Context;
  readonly resources: readonly Resource[];
  extensionStore(name: string, scope: Scope.Scope): Effect.Effect<StoreLake>;
  collecting(): void;
  beginStart(): void;
  ready(): void;
  registerNative(this: void, op: NativeOperation): void;
  startScheduler(scope: Scope.Scope): void;
  readonly scheduler: DrainOwner & { revoke(): void };
  readonly invocations: DrainOwner & {
    prepareShutdown(selection: "streams" | "all"): {
      abortForeign(): void;
      publishAndInterrupt(): void;
    };
  };
  stopping(): void;
  readonly drainEvents: Effect.Effect<void>;
  readonly closeEvents: Effect.Effect<void>;
  closeStore(): void;
}

interface DrainOwner {
  readonly name: string;
  readonly join: Effect.Effect<void, unknown>;
  abandon(): readonly Error[];
}

type Owner = {
  readonly name: string;
  readonly revocations: readonly (() => void)[];
} & (
  | { readonly kind: "legacy"; readonly stop: Effect.Effect<void, unknown> }
  | { readonly kind: "native"; readonly scope: Scope.Closeable }
);

/** Holds lake admission, startup and cleanup, and one ordered scope per native extension. */
export function createActivationHost(lake: LakeLifecycle) {
  const scope = Scope.makeUnsafe();
  const owners: Owner[] = [];
  const closing = Deferred.makeUnsafe<void>();
  const closed = Deferred.makeUnsafe<void, AggregateError>();
  const awaitClosed = Deferred.await(closed);
  const stopped = Exit.interrupt();
  let startup: Fiber.Fiber<void, unknown> | undefined;
  let starting = "runtime startup";
  let stopping = false;

  // A revoker can resume a parked effect on this stack, before stop interrupts it.
  function advance<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() =>
      stopping ? Deferred.await(closing).pipe(Effect.andThen(Effect.interrupt)) : work,
    );
  }

  const close = Effect.fnUntraced(function* (
    exit: Exit.Exit<unknown, unknown>,
    finishAdmitted: Effect.Effect<void> | undefined,
  ) {
    const revoke = lake.invocations.prepareShutdown(
      finishAdmitted === undefined ? "all" : "streams",
    );
    lake.stopping();
    lake.scheduler.revoke();
    // AbortSignal listeners see their own reason synchronously. All selected R1 signals
    // must have that reason before lake hooks or any native stream finalizer can run.
    revoke.abortForeign();
    const errors = revokeOwners(owners);
    revoke.publishAndInterrupt();
    // Streams are revoked before the wire grace, but admitted unary work may still finish.
    if (finishAdmitted !== undefined) yield* finishAdmitted;
    const budget = yield* makeShutdownBudget();
    if (finishAdmitted !== undefined) {
      const remaining = lake.invocations.prepareShutdown("all");
      remaining.abortForeign();
      remaining.publishAndInterrupt();
    }
    const boot = startup;
    startup = undefined;
    Deferred.doneUnsafe(closing, Effect.void);
    boot?.interruptUnsafe();
    const drains = yield* Effect.all(
      [
        drain(lake.scheduler),
        drain(lake.invocations),
        boot === undefined ? Effect.succeed([]) : budget.drain(starting, awaitStartup(boot)),
      ],
      { concurrency: 3 },
    );
    for (const failures of drains) errors.push(...failures);

    for (const owner of owners.toReversed()) {
      const result = yield* owner.kind === "native"
        ? budget.closeOwner(owner.name, owner.scope, exit)
        : budget.finalize(owner.name, owner.stop);
      errors.push(...result);
    }
    owners.length = 0;
    errors.push(
      ...(yield* budget.finalize("lake scope", Scope.close(scope, exit))),
      ...(yield* budget.finalize("store event delivery", lake.drainEvents)),
      ...(yield* budget.finalize("store event scope", lake.closeEvents)),
    );
    const stored = yield* Effect.exit(
      Effect.sync(() => {
        lake.closeStore();
      }),
    );
    if (Exit.isFailure(stored)) errors.push(...failureValues(stored.cause));
    yield* budget.release;
    if (errors.length > 0)
      return yield* Effect.fail(new AggregateError(errors, "Resource shutdown failed"));

    function drain(owner: DrainOwner) {
      return budget.drain(owner.name, owner.join, () => owner.abandon());
    }
  });

  function stop(
    exit: Exit.Exit<unknown, unknown> = startup === undefined ? Exit.void : stopped,
    finishAdmitted?: Effect.Effect<void>,
  ) {
    return Effect.suspend(() => {
      if (stopping) return awaitClosed;
      stopping = true;
      return Deferred.into(close(exit, finishAdmitted), closed).pipe(Effect.andThen(awaitClosed));
    });
  }

  const start = Effect.fnUntraced(function* (extensions: readonly Extension[]) {
    const bootScope = yield* Scope.make();
    const boots = yield* Scope.provide(bootScope)(FiberSet.make<void>());
    const boot = yield* advance(
      FiberSet.run(boots, activateAndStart(extensions), { startImmediately: false }),
    );
    startup = boot;
    const exit = yield* Effect.raceFirst(
      Fiber.await(boot),
      Deferred.await(closing).pipe(Effect.as(stopped)),
    );
    if (!stopping) startup = undefined;
    if (Exit.isSuccess(exit)) return yield* Scope.close(bootScope, exit);
    const cleanup = yield* Effect.exit(stop(exit));
    if (boot.pollUnsafe() !== undefined) yield* Scope.close(bootScope, exit);
    if (Exit.isSuccess(cleanup)) return yield* Effect.failCause(exit.cause);
    const error = failureValue(cleanup.cause);
    return yield* Effect.fail(
      new AggregateError([failureValue(exit.cause), error], "Runtime startup and cleanup failed", {
        cause: error,
      }),
    );
  });

  const activateAndStart = Effect.fnUntraced(function* (extensions: readonly Extension[]) {
    const selected = yield* orderExtensions(extensions);
    const starts: Effect.Effect<void, unknown>[] = [];
    let legacyCount = 0;
    collectLegacyResources("runtime");
    for (const { binding, native } of selected) {
      starting = `${binding.name} activation`;
      if (native === undefined) {
        yield* advance(settleLegacy(() => binding.activate(lake.context)));
        collectLegacyResources(binding.name);
      } else {
        const extensionScope = yield* advance(Scope.fork(scope));
        const revocations: Array<() => void> = [];
        owners.push({
          kind: "native",
          name: binding.name,
          revocations,
          scope: extensionScope,
        });
        const store = yield* advance(lake.extensionStore(binding.name, extensionScope));
        yield* advance(
          Scope.provide(extensionScope)(
            native.activate({
              ...store,
              ...operationRegistrars(lake.registerNative),
              id: lake.context.graph.lakeId,
              workspace: lake.context.workspace,
              onStart(work) {
                lake.collecting();
                starts.push(
                  namedStart(`${binding.name} start`, Scope.provide(extensionScope)(work)),
                );
              },
              onStopping(revokeExtension) {
                lake.collecting();
                revocations.push(revokeExtension);
              },
            }),
          ),
        );
      }
    }

    yield* advance(
      Effect.sync(() => {
        lake.beginStart();
      }),
    );
    for (const work of starts) yield* advance(work);
    yield* advance(
      Effect.sync(() => {
        lake.startScheduler(scope);
      }),
    );
    yield* advance(
      Effect.sync(() => {
        lake.ready();
      }),
    );

    function collectLegacyResources(extension: string): void {
      for (const [index, resource] of lake.resources.slice(legacyCount).entries()) {
        const name = `${extension} resource #${index + 1}`;
        let acquired = false;
        owners.push({
          kind: "legacy",
          name,
          revocations: [
            () => {
              if (acquired) resource.quiesce?.();
            },
          ],
          stop: legacyAction(() => {
            if (acquired) return resource.stop();
          }),
        });
        starts.push(
          namedStart(
            `${name} start`,
            settleLegacy(() => {
              acquired = true;
              return resource.start();
            }),
          ),
        );
      }
      legacyCount = lake.resources.length;
    }

    function namedStart(name: string, work: Effect.Effect<void, unknown>) {
      return Effect.suspend(() => {
        starting = name;
        return work;
      });
    }
  });

  return { start, stop };
}

// -- Private helpers --

function awaitStartup(boot: Fiber.Fiber<void, unknown>) {
  return Fiber.await(boot).pipe(
    Effect.flatMap((exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;
      const failures = exit.cause.reasons.filter((reason) => !Cause.isInterruptReason(reason));
      return failures.length === 0 ? Effect.void : Effect.failCause(Cause.fromReasons(failures));
    }),
  );
}

function revokeOwners(owners: readonly Owner[]): unknown[] {
  const errors: unknown[] = [];
  for (const owner of owners.toReversed()) {
    for (const revoke of owner.revocations.toReversed()) {
      try {
        revoke();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  return errors;
}

function legacyAction(action: () => void | Promise<void>) {
  return Effect.suspend(() => {
    const pending = action();
    return pending === undefined ? Effect.void : Effect.tryPromise((_signal) => pending);
  });
}

/** Install the join before calling legacy code, which can request stop before it returns. */
function settleLegacy(action: () => void | Promise<void>) {
  return Effect.suspend(() => {
    let pending: void | Promise<void>;
    const settle = legacyAction(() => pending);
    return Effect.sync(() => {
      pending = action();
    }).pipe(
      Effect.andThen(settle),
      Effect.onInterrupt(() => settle),
    );
  });
}

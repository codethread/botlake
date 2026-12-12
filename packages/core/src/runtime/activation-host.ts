import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { orderExtensions } from "./activation-registry.ts";
import type { Context, Extension, Resource } from "./context.ts";
import { failureValue, failureValues } from "./effect-bridge.ts";
import type { StoreLake } from "./extension-definition.ts";
import { operationRegistrars } from "./operations.ts";

interface LakeLifecycle {
  readonly context: Context;
  readonly resources: readonly Resource[];
  extensionStore(name: string, scope: Scope.Scope): Effect.Effect<StoreLake>;
  collecting(): void;
  beginStart(): void;
  ready(): void;
  startScheduler(scope: Scope.Scope): void;
  stopScheduler(): Promise<void>;
  stopping(): void;
  closeStore(): Promise<void>;
}

/** Holds the lake scope and one ordered child scope per selected extension. */
export function createActivationHost(lake: LakeLifecycle) {
  const scope = Scope.makeUnsafe();
  const owners: Array<Array<() => void>> = [];
  const closed = Deferred.makeUnsafe<void, AggregateError>();
  const awaitClosed = Deferred.await(closed);
  const revoked = Deferred.makeUnsafe<{
    readonly scheduler: Promise<void>;
    readonly errors: unknown[];
  }>();
  const afterRevocation = Deferred.await(revoked);
  const interrupted = afterRevocation.pipe(Effect.andThen(Effect.interrupt));
  let stopping = false;

  // A revoker can resume a parked effect on this stack, before stop interrupts it.
  function advance<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => (stopping ? interrupted : work));
  }

  function revoke() {
    if (stopping) return;
    stopping = true;
    lake.stopping();
    const scheduler = lake.stopScheduler();
    const errors: unknown[] = [];
    // The Promise facade used to revoke in the synchronous prefix of stop.
    for (const revocations of owners.toReversed()) {
      for (const revokeOwner of revocations.toReversed()) {
        try {
          revokeOwner();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    owners.length = 0;
    Deferred.doneUnsafe(revoked, Effect.succeed({ scheduler, errors }));
  }

  const close = Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
    revoke();
    const { scheduler, errors } = yield* afterRevocation;
    const drained = yield* Effect.exit(Effect.tryPromise((_signal) => scheduler));
    if (Exit.isFailure(drained)) errors.push(failureValue(drained.cause));
    const finalized = yield* Effect.exit(Scope.close(scope, exit));
    if (Exit.isFailure(finalized)) errors.push(...failureValues(finalized.cause));
    const stored = yield* Effect.exit(Effect.tryPromise((_signal) => lake.closeStore()));
    if (Exit.isFailure(stored)) errors.push(failureValue(stored.cause));
    if (errors.length > 0)
      return yield* Effect.fail(new AggregateError(errors, "Resource shutdown failed"));
  });

  function completeClose(exit: Exit.Exit<unknown, unknown>) {
    return Effect.asVoid(Deferred.complete(closed, close(exit)));
  }

  function stop(startup: AbortController | undefined) {
    if (stopping) return awaitClosed;
    revoke();
    if (startup === undefined) return completeClose(Exit.void).pipe(Effect.andThen(awaitClosed));
    // Startup's finalizer closes its scopes with the interrupted Exit and completes `closed`.
    startup.abort();
    return awaitClosed;
  }

  function start(extensions: readonly Extension[]) {
    // Install cleanup and let the bridge attach the abort signal before activation can call out.
    return Effect.yieldNow.pipe(
      Effect.andThen(activateAndStart(extensions)),
      Effect.onError((cause) => completeClose(Exit.failCause(cause))),
      Effect.catchCause((cause) =>
        Effect.exit(awaitClosed).pipe(
          Effect.flatMap((cleanup) => {
            if (Exit.isSuccess(cleanup)) return Effect.failCause(cause);
            const error = failureValue(cleanup.cause);
            return Effect.fail(
              new AggregateError(
                [failureValue(cause), error],
                "Runtime startup and cleanup failed",
                { cause: error },
              ),
            );
          }),
        ),
      ),
    );
  }

  const activateAndStart = Effect.fnUntraced(function* (extensions: readonly Extension[]) {
    const selected = yield* orderExtensions(extensions);
    const starts: Effect.Effect<void, unknown>[] = [];
    let legacyCount = 0;
    if (lake.resources.length > 0) {
      const revocations: Array<() => void> = [];
      owners.push(revocations);
      collectLegacyResources(yield* Scope.fork(scope), revocations);
    }

    for (const { binding, native } of selected) {
      const extensionScope = yield* advance(Scope.fork(scope));
      const revocations: Array<() => void> = [];
      owners.push(revocations);
      if (native === undefined) {
        yield* advance(settleLegacy(() => binding.activate(lake.context)));
        collectLegacyResources(extensionScope, revocations);
      } else {
        const store = yield* advance(lake.extensionStore(binding.name, extensionScope));
        yield* advance(
          Scope.provide(extensionScope)(
            native.activate({
              ...store,
              ...operationRegistrars((op) => {
                lake.context.register(op);
              }),
              id: lake.context.graph.lakeId,
              workspace: lake.context.workspace,
              onStart(work) {
                lake.collecting();
                starts.push(Scope.provide(extensionScope)(work));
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
    yield* Effect.suspend(() => {
      if (stopping) return interrupted;
      lake.ready();
      return Effect.void;
    });

    function collectLegacyResources(owner: Scope.Scope, revocations: Array<() => void>): void {
      for (const resource of lake.resources.slice(legacyCount)) {
        starts.push(
          Scope.addFinalizer(owner, settleLegacy(() => resource.stop()).pipe(Effect.orDie)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                revocations.push(() => {
                  resource.quiesce?.();
                });
              }),
            ),
            Effect.andThen(settleLegacy(() => resource.start())),
          ),
        );
      }
      legacyCount = lake.resources.length;
    }
  });

  return { start, stop };
}

// -- Private helpers --

/** Install the join before calling legacy code, which can request stop before it returns. */
function settleLegacy(action: () => void | Promise<void>) {
  return Effect.suspend(() => {
    let settle: Effect.Effect<void, unknown> = Effect.void;
    return Effect.suspend(() => {
      const pending = action();
      if (pending !== undefined) settle = Effect.tryPromise((_signal) => pending);
      return settle;
    }).pipe(Effect.onInterrupt(() => settle));
  });
}

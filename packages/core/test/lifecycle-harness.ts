import { expect } from "bun:test";

import { defineExtension, Fault, Runtime, type Extension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { createActivationHost } from "../src/runtime/activation-host.ts";
import { Bins } from "../src/runtime/executables.ts";
import { promiseInvocations } from "../src/runtime/invocation-interop.ts";
import { selectPeerCustody } from "../src/runtime/peer-custody-construction.ts";
import { createServiceProjection } from "../src/runtime/service-projection.ts";
import { createRegistrations } from "../src/runtime/store-events-construction.ts";

/** A clock and a parked drain at the activation seam; database recovery uses a real runner. */
export function lifecycleHarness(holdScheduler = true) {
  const clock = ManagedRuntime.make(TestClock.layer());
  const runtime = new Runtime({ database: ":memory:" });
  const registration = createRegistrations({
    bins: new Bins(),
    graph: runtime.graph,
    clock: runtime.context.clock,
    scheduler: runtime.scheduler,
    report(error) {
      throw error;
    },
    enqueue() {},
    collecting() {},
    validate: { opName() {} },
  });
  const order: string[] = [];
  const drain = Promise.withResolvers<void>();
  const lifecycle = createActivationHost({
    projections: createServiceProjection(
      promiseInvocations(runtime.context.env),
      () => runtime.graph.inTransaction,
    ),
    report() {},
    context: {
      ...runtime.context,
      resource(resource) {
        registration.callbacks.resource(resource);
      },
    },
    peerCustody: selectPeerCustody({}, runtime.context.workspace, (error) => {
      throw error;
    }).native,
    resources: registration.resources,
    extensionStore: (name, scope) => registration.extensionStore(name, scope),
    collecting() {},
    admission: () => "open",
    beginStart() {},
    ready() {},
    registerNative: registration.register,
    startScheduler() {},
    stopping() {
      order.push("admission closed");
    },
    scheduler: {
      name: "wake scheduler",
      revoke() {
        order.push("scheduler revoke");
      },
      join: Effect.suspend(() => {
        order.push("scheduler join");
        return holdScheduler ? Effect.tryPromise((_signal) => drain.promise) : Effect.void;
      }),
      abandon() {
        order.push("wakes fenced");
        return [new Error("Shutdown abandoned wake virtual/held")];
      },
    },
    invocations: {
      name: "unary invocations",
      prepareShutdown() {
        return {
          abortForeign() {},
          publishAndInterrupt() {
            order.push("invocations revoked");
          },
        };
      },
      join: Effect.void,
      abandon() {
        throw new Error("Expected synchronous join");
      },
    },
    drainEvents: Effect.void,
    closeEvents: Effect.void,
    closeStore() {
      order.push("store closed");
    },
  });
  return {
    order,
    start: (extensions: Extension[]) => clock.runPromise(lifecycle.start(extensions)),
    stop: () => clock.runPromise(lifecycle.stop()),
    advance: (ms: number) => clock.runPromise(TestClock.adjust(ms)),
    async close() {
      drain.resolve();
      await clock.dispose();
      await runtime.stop();
    },
  };
}

export async function nativeFinalizers() {
  for (const scenario of ["normal", "shutdown", "failed startup"] as const) {
    const host = lifecycleHarness(false);
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const native = defineExtension({
      name: "native-finalizers",
      activate(lake) {
        if (scenario === "failed startup")
          lake.onStart(Effect.fail(new Fault("fixture", "start refused")));
        const mark = (step: string) =>
          Effect.sync(() => {
            order.push(step);
          });
        return Effect.gen(function* () {
          const owner = yield* Effect.scope;
          yield* Scope.addFinalizer(owner, mark("outer first"));
          // The owner has map slots; bridge's only slot is an inline Scope.fork key.
          const bridge = yield* Scope.fork(owner);
          const nested = yield* Scope.fork(bridge);
          yield* Scope.addFinalizer(nested, mark("child first"));
          const middle = yield* Scope.fork(nested);
          yield* Scope.addFinalizer(
            middle,
            Effect.sync(() => {
              order.push("middle entered");
              entered.resolve();
            }).pipe(
              Effect.andThen(Effect.promise(() => release.promise)),
              Effect.andThen(
                Effect.sync(() => {
                  order.push("middle settled");
                  settled.resolve();
                }),
              ),
            ),
          );
          yield* Scope.addFinalizer(nested, mark("child last"));
          yield* Scope.addFinalizer(owner, mark("outer last"));
        });
      },
    });
    try {
      const starting = host.start([native()]);
      const operation = scenario === "failed startup" ? starting : starting.then(() => host.stop());
      const stopping = operation.then(
        () => null,
        (error: unknown) => error,
      );
      await entered.promise;
      const beforeMiddle = ["outer last", "child last", "middle entered"];
      expect(order).toEqual(beforeMiddle);
      if (scenario === "normal") {
        release.resolve();
        expect(await stopping).toBeNull();
        expect(order).toEqual([...beforeMiddle, "middle settled", "child first", "outer first"]);
      } else {
        await host.advance(2_999);
        expect(order).toEqual(beforeMiddle);
        await host.advance(1);
        const failure = await stopping;
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) throw failure;
        const shutdown = scenario === "shutdown" ? failure : failure.cause;
        if (!(shutdown instanceof AggregateError)) throw failure;
        if (scenario === "failed startup")
          expect(String(failure.errors[0])).toContain("start refused");
        expect(shutdown.errors.map(String)).toEqual([
          "Error: Shutdown abandoned native-finalizers child scope #2 child scope #1 child scope #2 finalizer #1; cleanup continued without waiting",
        ]);
        const afterExpiry = [...beforeMiddle, "child first", "outer first"];
        expect(order).toEqual(afterExpiry);
        release.resolve();
        await settled.promise;
        expect(order).toEqual([...afterExpiry, "middle settled"]);
      }
    } finally {
      release.resolve();
      await host.close();
    }
  }
}

export async function nativeUnaryShutdown() {
  const runtime = new Runtime({ database: ":memory:" });
  const entered = Promise.withResolvers<void>();
  const finalizing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const extension = defineExtension({
    name: "park-native",
    activate(lake) {
      lake.onStopping(() => {
        order.push("revoked");
      });
      lake.op({
        name: "park-native",
        description: "Hold a native unary until interruption",
        cli: false,
        input: Schema.Null,
        output: Schema.Null,
        handler: () =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              entered.resolve();
            }),
            () => Effect.never,
            () =>
              Effect.sync(() => {
                order.push("interrupted");
                finalizing.resolve();
              }).pipe(Effect.andThen(Effect.promise(() => release.promise))),
          ),
      });
    },
  });
  try {
    await runtime.start([extension()]);
    const reply = runtime.invoke("park-native", null).then(
      () => null,
      (failure: unknown) => failure,
    );
    await entered.promise;
    const stop = runtime.stop().then(() => {
      order.push("stopped");
    });
    expect(await reply).toMatchObject({ code: "drained" });
    await finalizing.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(order).toEqual(["revoked", "interrupted"]);
    release.resolve();
    await stop;
    expect(order).toEqual(["revoked", "interrupted", "stopped"]);
  } finally {
    release.resolve();
    await runtime.stop();
  }
}

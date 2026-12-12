import { defineExtension, defineOp, type Fault, type Extension } from "@botlake/core";
import { defineExtension as definePromiseExtension } from "@botlake/core/promise";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { z } from "zod";

const empty = Schema.Struct({});
const input = z.strictObject({});

export function releasedCallbackProbe() {
  return defineExtension({
    name: "released-callback",
    activate(lake) {
      lake.op({
        name: "released-callback",
        description: "Await a callback's escaped native write",
        input: empty,
        handler: () =>
          Effect.gen(function* () {
            const release = yield* Effect.sync(() => Promise.withResolvers<void>());
            const result = yield* Effect.sync(() => Promise.withResolvers<boolean>());
            let observed: AbortSignal | undefined;
            yield* lake.bridge.fromPromise((signal, callback) => {
              observed = signal;
              void callback
                .toPromise(() =>
                  Effect.uninterruptible(
                    Effect.promise(() => release.promise).pipe(
                      Effect.andThen(
                        lake.write((tx) => tx.graph.add({ title: "released write" }).title),
                      ),
                    ),
                  ),
                )
                .then(
                  () => {
                    result.resolve(true);
                  },
                  () => {
                    result.resolve(false);
                  },
                );
              return null;
            });
            release.resolve();
            return {
              aborted: observed?.aborted ?? false,
              published: yield* Effect.promise(() => result.promise),
            };
          }),
      });
    },
  })();
}

const provider = defineExtension({
  name: "ownership-provider",
  options: (options: {
    onRead?: () => void;
    onClose?: () => void | Promise<void>;
    onPull?: () => Promise<number>;
    refusal?: Fault;
  }) => options,
  activate(lake) {
    const { onPull, refusal } = lake.options;
    const second =
      refusal !== undefined
        ? Stream.fail(refusal)
        : onPull === undefined
          ? Stream.make(2)
          : Stream.fromEffect(Effect.uninterruptible(Effect.promise(onPull)));
    return {
      read: () =>
        Effect.sync(() => {
          lake.options.onRead?.();
          return 2;
        }),
      stream: () =>
        Stream.concat(
          Stream.fromEffect(
            Effect.acquireRelease(Effect.succeed(1), () =>
              Effect.promise(async () => lake.options.onClose?.()),
            ),
          ),
          second,
        ),
    };
  },
  promise(service, bridge) {
    return {
      read: () => bridge.toPromise(service.read),
      stream: () => bridge.toIterable(service.stream),
    };
  },
});

export function heldLegacyProjection(onRead: () => void) {
  const selected = provider({ onRead });
  const legacy: Extension = {
    name: "held-legacy",
    requires: [selected.name],
    activate(ctx) {
      const face = selected.instance(ctx);
      ctx.register(
        defineOp({
          name: "held-legacy",
          input,
          output: z.number(),
          stream: true,
          async *handler() {
            yield 1;
            yield await face.read();
          },
        }),
      );
    },
  };
  return [legacy, selected];
}

export function ownershipProjection(
  options: Parameters<typeof provider>[0],
  expose?: (iterator: AsyncIterator<number>) => Promise<void>,
) {
  const consumer = definePromiseExtension({
    name: "ownership-consumer",
    requires: { provider },
    activate(lake) {
      const face = lake.requires.provider;
      lake.op({
        name: "async-in-transaction",
        description: "Escape a started call from an atomic body",
        input,
        handler: () => {
          let pending: Promise<number> | undefined;
          lake.write((tx) => {
            tx.graph.add({ title: "transaction tried projection" });
            pending = face.read();
          });
          return pending ?? 0;
        },
      });
      lake.op({
        name: "owned-stream",
        description: "Hold an iterator after its first item",
        input,
        async handler() {
          const iterator = face.stream()[Symbol.asyncIterator]();
          await iterator.next();
          await expose?.(iterator);
          const next = await iterator.next();
          await iterator.return?.();
          return next.done === true ? null : next.value;
        },
      });
    },
  });
  return [consumer(), provider(options)];
}

export function legacySubscriber(record: (value: number, env: string | undefined) => void) {
  const selected = provider({});
  const legacy: Extension = {
    name: "projected-legacy-subscriber",
    requires: [selected.name],
    activate(ctx) {
      ctx.subscribe(async () => {
        record(await selected.instance(ctx).read(), ctx.env.bl["BL_PROJECTION_TEST"]);
      });
      ctx.register(
        defineOp({
          name: "projected-notify",
          input,
          output: z.string(),
          handler: () => ctx.graph.add({ title: "notify" }).id,
        }),
      );
    },
  };
  return [legacy, selected];
}

export function detachedMethod(
  waitForEntry: Promise<void>,
  enter: () => void,
  finalize: () => Promise<void>,
  record: (error: unknown) => void,
) {
  const native = defineExtension({
    name: "detached-method-provider",
    activate: () => ({
      run: () =>
        Effect.acquireUseRelease(
          Effect.void,
          () => Effect.sync(enter).pipe(Effect.andThen(Effect.never)),
          () => Effect.promise(finalize),
        ),
    }),
    promise: (service, bridge) => ({ run: () => bridge.toPromise(service.run) }),
  });
  const consumer = definePromiseExtension({
    name: "detached-method-consumer",
    requires: { native },
    activate(lake) {
      lake.op({
        name: "detached-method",
        description: "Return without waiting for the projected method",
        input,
        async handler() {
          void lake.requires.native.run().catch(record);
          await waitForEntry;
          return "returned";
        },
      });
    },
  });
  return [consumer(), native()];
}

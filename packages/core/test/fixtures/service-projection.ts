import {
  defineExtension,
  defineOp,
  Fault,
  nodeSchema,
  optional,
  runtimeExtension,
  withLegacyContext,
  type Extension,
  type RuntimeExtension,
  type PromiseProjection,
  type Tx,
} from "@botlake/core";
import { defineExtension as definePromiseExtension } from "@botlake/core/promise";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { z } from "zod";

const zText = z.strictObject({ text: z.string() });
const textInput = Schema.Struct({ text: Schema.String });
const empty = Schema.Struct({});
const nothing = z.strictObject({});
export const refusal = new Fault("fixture-refusal", "no admission", { retry: false });

type Observer = (step: string) => void;
export const provider = defineExtension({
  name: "projection-provider",
  source: import.meta.url,
  options: (label: string, record: Observer = () => {}) => ({ label, record }),
  activate: (lake) =>
    Effect.gen(function* () {
      const { label, record } = lake.options;
      record(`activated:${label}`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          record(`finalized:${label}`);
        }),
      );
      lake.guard((change) => {
        if (change.kind === "node" && change.after?.attributes["projectionOwned"] === true)
          throw refusal;
      });
      return {
        lookup: (value: string) => lake.read(() => `${label}:${value}`),
        map: (run: (value: string) => Effect.Effect<string, Fault>) => run(label),
        stream: () =>
          Stream.concat(
            Stream.fromEffect(
              Effect.acquireRelease(
                Effect.sync(() => {
                  record(`opened:${label}`);
                  return label;
                }),
                () =>
                  Effect.sync(() => {
                    record(`closed:${label}`);
                  }),
              ),
            ),
            Stream.never,
          ),
        admit: (tx: Tx, title: string) =>
          lake.join(tx, (owned) =>
            owned.graph.add({
              title,
              attributes: { projectionOwned: true },
            }),
          ),
        refuse: () => Effect.fail(refusal),
      };
    }),
  promise(service, bridge) {
    return {
      lookup: (value: string) => bridge.toPromise(() => service.lookup(value)),
      map: (run: (value: string, signal: AbortSignal) => Promise<string>) =>
        bridge.toPromise((call) =>
          service.map((value) => call.fromPromise((signal) => run(value, signal))),
        ),
      stream: () => bridge.toIterable(() => service.stream()),
      admit: service.admit,
      refuse: () => bridge.toPromise(service.refuse),
    };
  },
});

export interface LegacyOptions {
  wait?(signal: AbortSignal): Promise<string>;
  refused?(reason: unknown): void;
  capture?(bridge: PromiseProjection): void;
  stream?(signal: AbortSignal): AsyncIterable<string>;
}

function oldProvider(options: LegacyOptions) {
  return runtimeExtension({
    name: "old-provider",
    activate(ctx) {
      return {
        match: (other: string) => other === ctx.graph.lakeId,
        async apply(sig: AbortSignal, answer: (value: string) => Promise<string>) {
          return answer(await (options.wait?.(sig) ?? "old"));
        },
        stream(signal: AbortSignal) {
          return options.stream?.(signal) ?? items();
          async function* items() {
            yield "old first";
            yield "old second";
          }
        },
        refuse() {
          throw refusal;
        },
      };
    },
  });
}

const missing = defineExtension({
  name: "projection-optional",
  activate: () => ({ present: true }),
});

export function consumers(binding: ReturnType<typeof provider>, options: LegacyOptions = {}) {
  const old = oldProvider(options);
  // A custom binding getter uses the same Context as RuntimeExtension.instance.
  const custom = { get: old.instance.bind(old) };
  const native = defineExtension({
    name: "projection-native-consumer",
    requires: { old, provider, missing: optional(missing) },
    activate(lake) {
      const { old: legacy, provider: own } = lake.requires;
      const actual = withLegacyContext(lake, (ctx) => custom.get(ctx));
      if (actual !== legacy) throw new Error("Legacy Context mismatch");
      lake.op({
        name: "native-read",
        description: "native service",
        input: textInput,
        handler: ({ text }) => own.lookup(text),
      });
      lake.op({
        name: "reverse",
        description: "old provider with native callback",
        input: empty,
        handler: () =>
          lake.bridge
            .fromPromise((signal, call) => {
              options.capture?.(call);
              return legacy.apply(signal, (value) => call.toPromise(() => own.lookup(value)));
            })
            .pipe(Effect.flatMap((title) => lake.write((tx) => tx.graph.add({ title }).title))),
      });
      lake.op({
        name: "reverse-stream",
        description: "old provider stream",
        input: empty,
        stream: true,
        handler: () => Effect.succeed(lake.bridge.fromIterable((signal) => legacy.stream(signal))),
      });
      lake.op({
        name: "reverse-refuse",
        description: "old provider refusal",
        input: empty,
        handler: () => lake.bridge.fromPromise(() => legacy.refuse()),
      });
      lake.op({
        name: "optional",
        description: "optional service",
        input: empty,
        handler: () => Effect.succeed(lake.requires.missing?.present ?? false),
      });
    },
  });
  const promise = definePromiseExtension({
    name: "projection-promise-consumer",
    requires: { provider, old },
    activate(lake) {
      const { provider: face, old: legacy } = lake.requires;
      let started: string;
      lake.onStart(async () => {
        started = await face.lookup("start");
      });
      lake.op({
        name: "forward",
        description: "Promise consumer callback",
        input: nothing,
        handler: () =>
          face.map(
            async (value) => `${started}:${await face.lookup(value)}:${legacy.match(lake.id)}`,
          ),
      });
      lake.op({
        name: "forward-wait",
        description: "Try publishing after the callback caller leaves",
        input: nothing,
        handler: () =>
          face.map(async (_value, signal) => {
            const title = (await options.wait?.(signal)) ?? "forward";
            try {
              return lake.write((tx) => tx.graph.add({ title }).title);
            } catch (error) {
              options.refused?.(error);
              throw error;
            }
          }),
      });
      lake.op({
        name: "forward-stream",
        description: "Promise consumer stream",
        input: nothing,
        stream: true,
        async *handler() {
          yield* face.stream();
        },
      });
      lake.op({
        name: "forward-refuse",
        description: "Promise consumer refusal",
        input: nothing,
        handler: () => face.refuse(),
      });
      lake.op({
        name: "projection-admit",
        description: "same transaction admission",
        input: zText,
        handler: ({ text }) =>
          lake.write((tx) => {
            const item = face.admit(tx, text);
            if (text === "rollback") throw refusal;
            return item.id;
          }),
      });
    },
  });
  const oldConsumer: Extension = {
    name: "projection-old-consumer",
    requires: [binding.name],
    activate(ctx) {
      const instance: RuntimeExtension<ReturnType<typeof binding.instance>> = binding;
      const face = instance.instance(ctx);
      ctx.resource({
        async start() {
          await face.lookup("old-start");
        },
        stop() {},
      });
      ctx.register(
        defineOp({
          name: "legacy-forward",
          input: zText,
          output: nodeSchema.extend({ from: z.string().optional() }),
          handler: async ({ text }) => {
            const title = await face.lookup(text);
            return {
              ...ctx.graph.add({ title }),
              from: ctx.env.bl["BL_PROJECTION_TEST"] ?? "unset",
            };
          },
        }),
      );
    },
  };
  return [native(), promise(), oldConsumer, old];
}

export function releasedProbe(get: () => PromiseProjection | undefined) {
  return defineExtension({
    name: "released-projection",
    activate(lake) {
      lake.op({
        name: "released",
        description: "Try a callback from the previous request",
        input: empty,
        handler: () =>
          Effect.suspend(() => {
            const saved = get();
            if (saved === undefined) return Effect.die("missing callback probe");
            return lake.bridge.fromPromise(() =>
              saved.toPromise(() => Effect.succeed("must not run")),
            );
          }),
      });
    },
  })();
}

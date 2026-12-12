import {
  defineExtension,
  optional,
  type Extension,
  type Fault,
  type RuntimeExtension,
  type NativeProjection,
  type PromiseProjection,
} from "@botlake/core";
import { defineExtension as definePromiseExtension } from "@botlake/core/promise";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { provider } from "./fixtures/service-projection.ts";

export const binding: Extension = provider("typed");
export const selected: RuntimeExtension<{ lookup(text: string): Promise<string> }> =
  provider("typed");
const unfaced = defineExtension({
  name: "unfaced",
  activate: () => ({ run: () => Effect.succeed(1) }),
});
const sync = defineExtension({ name: "sync", activate: () => ({ run: () => 1 }) });
const promised = definePromiseExtension({
  name: "promised",
  options: (n: number) => n.toFixed(0),
  requires: { sync, provider: optional(provider) },
  activate(lake) {
    const count: number = lake.requires.sync.run();
    const work: Promise<string> | undefined = lake.requires.provider?.lookup(lake.options);
    return { count, work };
  },
});

export const native = defineExtension({
  name: "native-service-types",
  requires: { promised, provider },
  activate(lake) {
    const count: number = lake.requires.promised.count;
    const found: Effect.Effect<string, Fault> = lake.requires.provider.lookup("value");
    // @ts-expect-error -- Service retrieval is limited to declared requirements.
    const missing: unknown = lake.requires.sync;
    return { count, found, missing };
  },
});

export const invalidPromise = definePromiseExtension({
  name: "invalid-face",
  // @ts-expect-error -- A native async dependency must expose a Promise face.
  requires: { unfaced },
  activate() {},
});

export const invalidOptionalPromise = definePromiseExtension({
  name: "invalid-optional-face",
  // @ts-expect-error -- An optional dependency still requires a Promise face when present.
  requires: { unfaced: optional(unfaced) },
  activate() {},
});

export const invalidSelection = defineExtension({
  name: "invalid-selection",
  // @ts-expect-error -- Requires takes the inert definition, never a selected value.
  requires: { provider: provider("wrong") },
  activate() {},
});

class Missing extends Context.Service<Missing, string>()("projection/type-test") {}
declare const project: PromiseProjection;
type ExpectFalse<T extends false> = T;
export type ProjectionContext = [
  ExpectFalse<"fromPromise" extends keyof PromiseProjection ? true : false>,
  ExpectFalse<"toPromise" extends keyof NativeProjection ? true : false>,
  ExpectFalse<
    (() => Effect.Effect<string, never, Missing>) extends Parameters<
      typeof project.toPromise<string>
    >[0]
      ? true
      : false
  >,
  ExpectFalse<
    (() => Stream.Stream<string, never, Missing>) extends Parameters<
      typeof project.toIterable<string>
    >[0]
      ? true
      : false
  >,
];

export function badResults(nativeFace: NativeProjection, promiseFace: PromiseProjection) {
  // @ts-expect-error -- Do not lose nested Effect work in a Promise result.
  void promiseFace.toPromise(() => Effect.succeed({ hidden: Effect.succeed(1) }));
  // @ts-expect-error -- Do not lose nested Effect work in a stream item.
  void promiseFace.toIterable(() => Stream.make({ hidden: Effect.succeed(1) }));
  // @ts-expect-error -- A foreign Promise must produce settled data.
  void nativeFace.fromPromise(async () => ({ hidden: Effect.succeed(1) }));
  // @ts-expect-error -- A foreign iterable must produce settled data.
  void nativeFace.fromIterable(async function* () {
    yield { hidden: Effect.succeed(1) };
  });
}

const nested = defineExtension({
  name: "unfaced-nested",
  activate: () => ({ api: { method: () => Effect.succeed(1) } }),
});
export const nestedDependency = definePromiseExtension({
  name: "unfaced-nested-consumer",
  // @ts-expect-error -- Nested Effect methods need a face as well.
  requires: { nested },
  activate() {},
});

export const asyncNative = defineExtension({
  name: "async-native",
  // @ts-expect-error -- Activation is a plain value or scoped Effect, not a Promise.
  activate: async () => 42,
});
export const asyncFace = defineExtension({
  name: "async-face",
  activate: () => 42,
  // @ts-expect-error -- A face is built synchronously.
  promise: async (value) => ({ value }),
});

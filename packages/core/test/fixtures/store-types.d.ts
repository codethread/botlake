import type { Lake } from "@botlake/core";
import type * as Effect from "effect/Effect";

import type { ReadTx, Tx } from "../../src/runtime/transaction.ts";

declare const lake: Lake;
type Reject<T extends false> = T;
type ConditionalPromise = 1 | Promise<1>;
type ConditionalEffect = 1 | Effect.Effect<1>;

// A regression that admits any of these callbacks or capabilities fails `mise run types`.
export type TransactionMustStaySynchronous = [
  Reject<
    (() => ConditionalPromise) extends Parameters<typeof lake.write<ConditionalPromise>>[0]
      ? true
      : false
  >,
  Reject<
    (() => ConditionalEffect) extends Parameters<typeof lake.write<ConditionalEffect>>[0]
      ? true
      : false
  >,
  Reject<
    (() => ConditionalPromise) extends Parameters<typeof lake.read<ConditionalPromise>>[0]
      ? true
      : false
  >,
  Reject<
    (() => Promise<void>) extends Parameters<typeof lake.join<Promise<void>>>[1] ? true : false
  >,
  Reject<(() => Effect.Effect<void>) extends Parameters<Lake["guard"]>[0] ? true : false>,
  Reject<(() => Promise<undefined>) extends Parameters<Lake["onEmit"]>[1] ? true : false>,
  Reject<(() => Effect.Effect<void>) extends Parameters<Lake["onEmit"]>[1] ? true : false>,
  Reject<"add" extends keyof ReadTx["graph"] ? true : false>,
  Reject<"run" extends keyof ReturnType<ReadTx["db"]["query"]> ? true : false>,
  Reject<ReadTx extends Tx ? true : false>,
];

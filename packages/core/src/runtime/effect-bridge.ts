import type { StandardSchemaV1 } from "@standard-schema/spec";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { encode, isFault } from "../core/json.ts";
import type { Context as LegacyContext, Invocation } from "./context.ts";
import { standardSchemaFault } from "./standard-schema.ts";

/** Preserve thrown values and Faults at Core's existing Promise entry points. */
export function runLakeEffect<A, E>(work: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromiseExit(work, { signal }).then((exit) => {
    if (Exit.isFailure(exit)) throw failureValue(exit.cause);
    return exit.value;
  });
}

/** Reject with the typed failure exactly as the work produced it, unwrapping nothing. */
export function runExactEffect<A, E>(work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromiseExit(work).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  });
}

/** The Promise facade preserves the external caller's abort reason, not Effect's interrupt marker. */
export async function runSignalledLakeEffect<A, E>(
  work: Effect.Effect<A, E>,
  signal?: AbortSignal,
  context = Context.empty(),
): Promise<A> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExitWith(context)(work, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
  throw failureValue(exit.cause);
}

/** Classify a refusal only after the synchronous operation has unwound. */
export function attemptFault<A>(work: () => A) {
  return Effect.try(work).pipe(
    Effect.catchTag("UnknownError", ({ cause }) =>
      isFault(cause) ? Effect.fail(cause) : Effect.die(cause),
    ),
  );
}

export function failureValue<E>(cause: Cause.Cause<E>): unknown {
  if (cause.reasons.length <= 1) return unwrapForeignError(Cause.squash(cause));
  return new AggregateError(failureValues(cause), "Multiple lake failures");
}

export function failureValues<E>(cause: Cause.Cause<E>): unknown[] {
  return cause.reasons.map((reason) =>
    unwrapForeignError(Cause.squash(Cause.fromReasons([reason]))),
  );
}

export async function bindLegacyInstance<T>(
  activate: () => T | Promise<T>,
  bind: (value: T) => void,
): Promise<void> {
  bind(await activate());
}

/** The caller observes abort independently of settlement. The owner keeps joining the work. */
export function observeUntilAbort<A>(
  signal: AbortSignal,
  pending: Promise<A>,
  lateFailure: (error: unknown) => void,
): Promise<A> {
  const observed = new Promise<"revoked" | "settled">((resolve) => {
    let revoked = false;
    function abort(): void {
      revoked = true;
      resolve("revoked");
    }
    function settle(): void {
      signal.removeEventListener("abort", abort);
      resolve("settled");
    }
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void pending.then(settle, (error: unknown) => {
      settle();
      if (revoked && error !== signal.reason) lateFailure(error);
    });
  });
  return observed.then((terminal) => {
    if (terminal === "revoked") signal.throwIfAborted();
    return pending;
  });
}

interface StreamLifetime {
  readonly context: Context.Context<never>;
  checkPull(): void;
  checkReturn(): void;
  track(start: () => Promise<void>): Promise<void>;
  latePullFailure(error: unknown): void;
}

/** Hold the native Stream scope across pulls, including while the legacy consumer is idle. */
export function streamAsIterable<A, E>(
  stream: Stream.Stream<A, E, Scope.Scope>,
  signal?: AbortSignal,
  lifetime?: StreamLifetime,
): AsyncIterable<A> {
  return {
    [Symbol.asyncIterator]() {
      const scope = Scope.makeUnsafe();
      const context = Context.add(lifetime?.context ?? Context.empty(), Scope.Scope, scope);
      const iterator = Stream.toAsyncIterableWith(stream, context)[Symbol.asyncIterator]();
      const done: IteratorReturnResult<undefined> = { done: true, value: undefined };
      let closing: Promise<void> | undefined;
      function close(exit: Exit.Exit<unknown, unknown>): Promise<void> {
        if (closing !== undefined) return closing;
        signal?.removeEventListener("abort", abort);
        const cleanup = Effect.suspend(() => {
          const returned = iterator.return?.();
          return returned === undefined ? Effect.void : Effect.tryPromise((_signal) => returned);
        });
        // Publish the pull's chosen terminal without waiting for provider finalizers.
        const start = () =>
          runLakeEffect(
            Effect.yieldNow.pipe(
              Effect.andThen(cleanup),
              Effect.ensuring(Scope.close(scope, exit)),
              Effect.asVoid,
            ),
          );
        closing =
          lifetime === undefined
            ? start().catch((cause: unknown) =>
                runLakeEffect(Effect.logError("Error closing a lake stream", cause)),
              )
            : lifetime.track(start);
        return closing;
      }
      function abort(): void {
        void close(Exit.interrupt());
      }
      return {
        async next() {
          lifetime?.checkPull();
          signal?.throwIfAborted();
          if (closing !== undefined) return done;
          signal?.addEventListener("abort", abort, { once: true });
          try {
            const pull = iterator.next();
            const item = await (signal === undefined
              ? pull
              : observeUntilAbort(signal, pull, (cause) => {
                  if (lifetime === undefined)
                    void runLakeEffect(
                      Effect.logError("Error in a revoked lake stream pull", cause),
                    );
                  else lifetime.latePullFailure(cause);
                }));
            // Raw settlement can win observation just before revocation. This item has not
            // been handed to the Promise reader yet.
            signal?.throwIfAborted();
            if (item.done === true) void close(Exit.void);
            return item;
          } catch (error) {
            void close(Exit.fail(error));
            throw error;
          }
        },
        async return() {
          lifetime?.checkReturn();
          await close(Exit.void);
          return done;
        },
      };
    },
  };
}

/** R1 Promise transport distinguishes AsyncIterables from unary results. */
export function isStream(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/** R1 Standard Schema is a foreign validator and may return a Promise. */
export async function invokeStandardOp<I extends StandardSchemaV1>(
  descriptor: {
    input: I;
    output: StandardSchemaV1;
    stream?: boolean;
    handler(
      input: StandardSchemaV1.InferOutput<I>,
      ctx: LegacyContext,
      request: Invocation,
    ): unknown;
  },
  input: unknown,
  ctx: LegacyContext,
  request: Invocation,
): Promise<unknown> {
  const parsed = await validate(descriptor.input, input);
  request.signal.throwIfAborted();
  const result = await descriptor.handler(parsed, ctx, request);
  if (descriptor.stream === true && isStream(result)) {
    const iterable = result;
    async function* stream(): AsyncGenerator {
      for await (const item of iterable) {
        request.signal.throwIfAborted();
        const output = await validate(descriptor.output, item, "output");
        encode(output);
        yield output;
      }
    }
    return stream();
  }
  const output = await validate(descriptor.output, result, "output");
  encode(output);
  return output;
}

// -- Private helpers --

async function validate<S extends StandardSchemaV1>(
  schema: S,
  value: unknown,
  phase: "input" | "output" = "input",
): Promise<StandardSchemaV1.InferOutput<S>> {
  const result = await schema["~standard"].validate(value);
  if (result.issues !== undefined) throw standardSchemaFault(phase, result.issues);
  return result.value;
}

function unwrapForeignError(error: unknown): unknown {
  return Cause.isUnknownError(error) ? error.cause : error;
}

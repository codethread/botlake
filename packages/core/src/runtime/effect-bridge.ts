import type { StandardSchemaV1 } from "@standard-schema/spec";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import { encode, Fault, isFault } from "../core/json.ts";
import type { Context, Invocation } from "./context.ts";

/** Preserve thrown values and Faults at Core's existing Promise entry points. */
export function runLakeEffect<A, E>(work: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromiseExit(work, { signal }).then((exit) => {
    if (Exit.isFailure(exit)) throw failureValue(exit.cause);
    return exit.value;
  });
}

/** The Promise facade preserves the external caller's abort reason, not Effect's interrupt marker. */
export async function runSignalledLakeEffect<A, E>(
  work: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(work, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
  throw failureValue(exit.cause);
}

/** Observer shutdown ignores interruption, not defects that happen after revocation. */
export async function runLakeObserver(
  work: Effect.Effect<void>,
  signal: AbortSignal,
  report: (error: unknown) => void,
): Promise<void> {
  const exit = await Effect.runPromiseExit(work, { signal });
  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
    report(failureValue(exit.cause));
}

/** Classify a refusal only after the synchronous operation has unwound. */
export function attemptFault<A>(work: () => A) {
  return Effect.try(work).pipe(
    Effect.catchTag("UnknownError", ({ cause }) =>
      isFault(cause) ? Effect.fail(cause) : Effect.die(cause),
    ),
  );
}

/** Legacy observers may return a foreign promise with no cancellation protocol. */
export function legacyObserver(
  run: () => unknown,
  report: (error: unknown) => void,
): Effect.Effect<void> {
  return Effect.suspend(() => {
    const value = run();
    if (Effect.isEffect(value))
      return Effect.die(new TypeError("Legacy observer returned an Effect"));
    return Predicate.isPromiseLike(value)
      ? Effect.asVoid(Effect.tryPromise((_signal) => value))
      : Effect.void;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            report(failureValue(cause));
          }),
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

/** Hold the native Stream scope across pulls, including while the legacy consumer is idle. */
export function streamAsIterable<A, E>(
  stream: Stream.Stream<A, E>,
  signal: AbortSignal,
): AsyncIterable<A> {
  const source = Stream.toAsyncIterable(stream);
  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]();
      const detach = () => {
        signal.removeEventListener("abort", abort);
      };
      async function close(): Promise<IteratorResult<A>> {
        detach();
        return (await iterator.return?.()) ?? { done: true, value: undefined };
      }
      function abort(): void {
        void close().catch((cause: unknown) =>
          runLakeEffect(Effect.logError("Error closing an aborted lake stream", cause)),
        );
      }
      return {
        async next() {
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          try {
            const item = await iterator.next();
            signal.throwIfAborted();
            if (item.done === true) detach();
            return item;
          } catch (error) {
            detach();
            signal.throwIfAborted();
            throw error;
          }
        },
        return: close,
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
    handler(input: StandardSchemaV1.InferOutput<I>, ctx: Context, request: Invocation): unknown;
  },
  input: unknown,
  ctx: Context,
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
  if (result.issues !== undefined)
    throw new Fault(
      "validation",
      `${phase} schema validation failed`,
      result.issues.map((issue) => ({
        message: issue.message,
        ...(issue.path === undefined
          ? {}
          : {
              path: issue.path.map((segment) => {
                const key = typeof segment === "object" ? segment.key : segment;
                return typeof key === "symbol" ? String(key) : key;
              }),
            }),
      })),
    );
  return result.value;
}

function unwrapForeignError(error: unknown): unknown {
  return Cause.isUnknownError(error) ? error.cause : error;
}

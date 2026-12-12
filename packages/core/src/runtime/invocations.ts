import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Fault } from "../core/json.ts";
import type { Clock } from "./clock.ts";
import type { Context, Invocation, Op } from "./context.ts";
import { failureValue, isStream } from "./effect-bridge.ts";
import {
  disconnected,
  invocationIterable,
  legacyInvocationSignal,
  legacyStream,
  type LegacyEnvironment,
} from "./invocation-interop.ts";
import { executeNative, nativeFailure, type Call, type RegisteredOperation } from "./operations.ts";

const invocationDrained = new Fault("drained", "Lake invocation was interrupted by drain");
const end: IteratorReturnResult<undefined> = { done: true, value: undefined };

type Reason = NonNullable<Call["reason"]>;
type Reply<A> = Deferred.Deferred<A, unknown>;
interface Request {
  readonly op: RegisteredOperation;
  readonly invocation: Omit<Invocation, "signal">;
  readonly signal: AbortSignal | undefined;
  readonly env: Context["env"];
  readonly input: Effect.Effect<unknown, unknown>;
  readonly onText: (() => void) | undefined;
}

/** Request state is local to this admission, not keyed by the caller's request id. */
export function createInvocations(
  clock: Clock,
  legacy: LegacyEnvironment,
  context: Context,
  report: (error: unknown) => void,
) {
  // A shutdown budget must never join abandoned masked finalizers a second time.
  const scope = Scope.makeUnsafe();
  let fibers: FiberSet.FiberSet<void>;
  const active = new Set<ReturnType<typeof newRequest>>();

  return {
    start: Scope.provide(scope)(FiberSet.make<void>()).pipe(
      Effect.tap((set) =>
        Effect.sync(() => {
          fibers = set;
        }),
      ),
      Effect.asVoid,
    ),
    invoke(request: Request) {
      const lifetime = newRequest(request);
      active.add(lifetime);
      return lifetime.run;
    },
    revoke() {
      // R1 streams keep their host-managed terminal (including a successful event-stream end).
      const revocations = [...active].flatMap((request) => {
        if (!request.stopsWithLake) return [];
        const revoke = request.record("shutdown", invocationDrained);
        return revoke === undefined ? [] : [revoke];
      });
      for (const revoke of revocations) revoke();
    },
    join: Effect.suspend(() =>
      Effect.forEach(
        [...active].filter(({ stopsWithLake }) => stopsWithLake),
        ({ settled }) => settled,
        { concurrency: 1, discard: true },
      ).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            // A legacy stream may still be finishing outside the lake's shutdown path.
            return active.size === 0 ? Scope.close(scope, Exit.void) : Effect.void;
          }),
        ),
      ),
    ),
    abandon() {
      return [...active]
        .filter(({ stopsWithLake }) => stopsWithLake)
        .map(({ label }) => new Error(`Shutdown abandoned ${label}`));
    },
  };

  function newRequest({ op, invocation, signal, env, input, onText }: Request) {
    const { deadline, requestId } = invocation;
    const late = new Fault("deadline", `Op deadline exceeded: ${op.name}`);
    const native = executeNative in op;
    const stopsWithLake = native || !op.stream;
    const label = `${op.stream ? "stream" : "unary"} invocation ${op.name} (${requestId})`;
    const terminal = Deferred.makeUnsafe<never, unknown>();
    const settled = Deferred.makeUnsafe<void>();
    let stopped: { reason: Reason; error: Error; signalReason: unknown } | undefined;
    let interrupt: (() => void) | undefined;
    let disarm: (() => void) | undefined;
    let finished = false;
    let handedOff = false;
    let waiting: Reply<IteratorResult<unknown>> | undefined;
    const opened = Deferred.makeUnsafe<unknown, unknown>();
    const lifetime = {
      record,
      stopsWithLake,
      label,
      run: Effect.suspend(start),
      settled: Deferred.await(settled),
    };
    return lifetime;

    function start() {
      signal?.addEventListener("abort", disconnect, { once: true });
      if (signal?.aborted === true) disconnect();
      if (deadline !== null && stopped === undefined) {
        disarm = clock.arm(deadline, expire);
        checkTime();
      }
      const work = Effect.withFiber((fiber) => {
        if (native)
          interrupt = () => {
            fiber.interruptUnsafe();
          };
        if (stopped !== undefined) return Effect.interrupt;
        const facts = {
          ...invocation,
          output: {
            format: invocation.output.format,
            text(value: string) {
              if (native || !op.stream) check();
              onText?.();
              return value;
            },
          },
        };
        return executeNative in op
          ? runNative(op, {
              ...facts,
              env: env.bl,
              get reason() {
                // A stream can finalize inline before the failed pull reaches its downstream.
                checkTime();
                return stopped?.reason;
              },
            })
          : runLegacy(op, facts);
      });
      return FiberSet.run(
        fibers,
        work.pipe(Effect.onExit(settle), Effect.exit, Effect.asVoid),
      ).pipe(Effect.andThen(observe(opened)));
    }

    function settle(exit: Exit.Exit<unknown, unknown>) {
      return Effect.sync(() => {
        if (Exit.isSuccess(exit)) {
          if (waiting !== undefined) reply(waiting, Effect.succeed(end));
          reply(opened, Effect.succeed(exit.value));
        } else {
          const error = native ? nativeFailure(exit.cause) : failureValue(exit.cause);
          if (waiting !== undefined) reply(waiting, Effect.fail(error));
          reply(opened, Effect.fail(error));
          if (native && stopped !== undefined && !Cause.hasInterruptsOnly(exit.cause))
            report(new Error(`Failure after revocation of ${label}`, { cause: error }));
        }
        if (handedOff) active.delete(lifetime);
        else finish();
      });
    }

    function runNative(
      operation: Extract<RegisteredOperation, { [executeNative]: unknown }>,
      call: Call,
    ) {
      return Effect.scoped(
        Effect.gen(function* () {
          const live = Effect.suspend(() => {
            checkTime();
            return stopped === undefined ? Effect.void : Effect.interrupt;
          });
          function fence<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
            return Effect.onExit(work, () => Effect.sync(checkTime));
          }
          const payload = yield* input.pipe(fence);
          yield* live;
          const answer = yield* operation[executeNative](payload, call).pipe(fence);
          yield* live;
          if (answer.kind === "unary") return answer.value;
          const demand = yield* Queue.unbounded<Reply<IteratorResult<unknown>>>();
          const next = Effect.suspend(() => {
            if (stopped !== undefined) return Effect.fail(stopped.error);
            if (finished) return Effect.succeed(end);
            const ticket = Deferred.makeUnsafe<IteratorResult<unknown>, unknown>();
            Queue.offerUnsafe(demand, ticket);
            return observe(ticket);
          });
          reply(
            opened,
            Effect.succeed(
              invocationIterable(next, () => {
                cancel("disconnect", new Fault("cancelled", "Stream closed"));
              }),
            ),
          );
          waiting = yield* Queue.take(demand);
          const pull = yield* Stream.toPull(answer.items).pipe(fence);
          for (;;) {
            yield* live;
            const chunk = yield* pull.pipe(
              fence,
              Pull.catchDone(() => Effect.succeed(null)),
            );
            yield* live;
            if (chunk === null) return;
            // The executor produces one encoded item per pull.
            reply(waiting, Effect.succeed({ done: false, value: chunk[0] }));
            waiting = undefined;
            waiting = yield* Queue.take(demand);
          }
        }),
      );
    }

    function runLegacy(operation: Op, facts: Omit<Invocation, "signal">) {
      const foreign = legacyInvocationSignal(() => stopped?.signalReason);
      interrupt = () => {
        foreign.revoke();
      };
      const call = { ...facts, signal: foreign.signal };
      return input.pipe(
        Effect.flatMap((payload) => {
          check();
          // Do not interrupt observation of an admitted legacy unary Promise: the lake joins
          // actual settlement, not the caller's already-revoked result.
          return Effect.tryPromise((_signal) =>
            legacy.run(env, () => operation.invoke(payload, context, call)),
          );
        }),
        Effect.map((result) => {
          check();
          if (!isStream(result)) return result;
          const stream = legacyStream(result, {
            enter: (run) => legacy.run(env, run),
            signal: foreign.signal,
            checkTime,
            deadlineFault: () => (stopped?.reason === "deadline" ? stopped.error : undefined),
            close: () => {
              cancel("disconnect", new Fault("cancelled", "Stream closed"));
            },
            label,
            report,
          });
          handedOff = true;
          return stream;
        }),
      );
    }

    function observe<A>(ticket: Reply<A>) {
      // Race only the observations. The winning terminal never joins the worker or its scope.
      return Effect.raceFirst(Deferred.await(terminal), Deferred.await(ticket));
    }
    function checkTime(): void {
      if (deadline !== null && clock.now() >= deadline) expire();
    }
    function check(): void {
      checkTime();
      if (stopped !== undefined) throw stopped.error;
    }
    function expire(): void {
      cancel("deadline", late);
    }
    function disconnect(): void {
      const reason: unknown = signal?.reason;
      // The wire relay currently closes upstream on drain before the runner revokes requests.
      // This edge sees disconnect; embedded Runtime.stop records shutdown directly.
      cancel("disconnect", disconnected(reason), reason);
    }
    function record(reason: Reason, error: Error, signalReason: unknown = error) {
      if (finished || stopped !== undefined) return;
      stopped = { reason, error, signalReason };
      detach();
      return () => {
        // Publish the answer before interruption can enter user finalizers synchronously.
        reply(terminal, Effect.fail(error));
        interrupt?.();
      };
    }
    function cancel(reason: Reason, error: Error, signalReason: unknown = error): void {
      record(reason, error, signalReason)?.();
    }
    function finish(): void {
      finished = true;
      detach();
      active.delete(lifetime);
      reply(settled, Effect.void);
    }
    function detach(): void {
      disarm?.();
      disarm = undefined;
      signal?.removeEventListener("abort", disconnect);
    }
  }
}

function reply<A, E>(target: Deferred.Deferred<A, E>, result: Effect.Effect<A, E>): void {
  Deferred.doneUnsafe(target, result);
}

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
  invocationSignal,
  legacyStream,
} from "./invocation-interop.ts";
import { nativeFailure, type Call, type NativeInvocation } from "./operations.ts";
import type { ServiceProjection } from "./service-projection.ts";

export const invocationDrained = new Fault("drained", "Lake invocation was interrupted by drain");
const end: IteratorReturnResult<undefined> = { done: true, value: undefined };

type Reason = NonNullable<Call["reason"]>;
type Reply<A> = Deferred.Deferred<A, unknown>;

export type InvocationAnswer =
  | { readonly kind: "unary"; readonly value: unknown }
  | {
      readonly kind: "stream";
      readonly next: Effect.Effect<IteratorResult<unknown>, unknown>;
      readonly asIterable: () => AsyncIterable<unknown>;
    };
type Request = {
  readonly name: string;
  readonly hosted: boolean;
  readonly invocation: Omit<Invocation, "signal">;
  readonly signal: AbortSignal | undefined;
  readonly env: Context["env"];
  readonly onText: (() => void) | undefined;
} & (
  | { readonly kind: "native"; readonly plan: Effect.Effect<NativeInvocation, unknown> }
  | { readonly kind: "legacy"; readonly op: Op; readonly payload: Effect.Effect<unknown, unknown> }
);

/** Request state is local to this admission, not keyed by the caller's request id. */
export function createInvocations(
  clock: Clock,
  context: Context,
  report: (error: unknown) => void,
  projections: ServiceProjection,
) {
  // A shutdown budget must never join abandoned masked finalizers a second time.
  const scope = Scope.makeUnsafe();
  let fibers: FiberSet.FiberSet<void>;
  const active = new Set<ReturnType<typeof newRequest>>();
  let closingStreams = false;

  const recordShutdown = (request: ReturnType<typeof newRequest>) =>
    request.record("shutdown", invocationDrained);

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
    prepareShutdown(selection: "streams" | "all") {
      closingStreams = true;
      // Record every affected reason before any finalizer can run on this stack.
      const revocations = [...active].flatMap((request) => {
        if (!request.stopsWithLake || (selection === "streams" && !request.stream)) return [];
        const revoke = recordShutdown(request);
        return revoke === undefined ? [] : [revoke];
      });
      return {
        abortForeign() {
          for (const revoke of revocations) revoke.abortForeign?.();
        },
        publishAndInterrupt() {
          for (const revoke of revocations) revoke.publishAndInterrupt();
        },
      };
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

  function newRequest(request: Request) {
    const { name, hosted, invocation, signal, env, onText } = request;
    const { deadline, requestId } = invocation;
    const late = new Fault("deadline", `Op deadline exceeded: ${name}`);
    const native = request.kind === "native";
    const legacyStreamDeclared = !native && request.op.stream;
    // Embedded R1 streams can complete normally when a resource stops (e.g. events).
    const stopsWithLake = hosted || !legacyStreamDeclared;
    let nativeStream = false;
    const label = () =>
      `${nativeStream || legacyStreamDeclared ? "stream" : "unary"} invocation ${name} (${requestId})`;
    const terminal = Deferred.makeUnsafe<never, unknown>();
    const settled = Deferred.makeUnsafe<void>();
    let stopped: { reason: Reason; error: Error; signalReason: unknown } | undefined;
    let interruptNative: (() => void) | undefined;
    let abortForeign: (() => void) | undefined;
    let disarm: (() => void) | undefined;
    let finished = false;
    let answered = false;
    let handedOff = false;
    let waiting: Reply<IteratorResult<unknown>> | undefined;
    const opened = Deferred.makeUnsafe<InvocationAnswer, unknown>();
    const control = {
      get label() {
        return label();
      },
      reason() {
        checkTime();
        return stopped?.signalReason;
      },
      revocation: () => (stopped === undefined ? undefined : { reason: stopped.signalReason }),
      report,
    };
    const projection = projections.caller(control, env);
    const lifetime = {
      record,
      stopsWithLake,
      get stream() {
        // A legacy declaration only says it *may* return a stream.
        return native ? nativeStream : handedOff;
      },
      get label() {
        return label();
      },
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
      const work = Effect.withFiber((fiber): Effect.Effect<InvocationAnswer | void, unknown> => {
        if (native)
          interruptNative = () => {
            fiber.interruptUnsafe();
          };
        if (stopped !== undefined) return Effect.interrupt;
        const facts = {
          ...invocation,
          output: {
            format: invocation.output.format,
            text(value: string) {
              if (!legacyStreamDeclared) check();
              onText?.();
              return value;
            },
          },
        };
        return native
          ? runNative(request.plan, {
              ...facts,
              env: env.bl,
              get reason() {
                // A stream can finalize inline before the failed pull reaches its downstream.
                checkTime();
                return stopped?.reason;
              },
            })
          : runLegacy(request.op, request.payload, facts);
      });
      return FiberSet.run(
        fibers,
        work.pipe(Effect.onExit(settle), Effect.exit, Effect.asVoid),
      ).pipe(Effect.andThen(observe(opened)));
    }

    function publish(exit: Exit.Exit<InvocationAnswer | void, unknown>): void {
      if (Exit.isSuccess(exit)) {
        if (waiting !== undefined) reply(waiting, Effect.succeed(end));
        if (exit.value !== undefined) reply(opened, Effect.succeed(exit.value));
      } else {
        const error = native ? nativeFailure(exit.cause) : failureValue(exit.cause);
        if (waiting !== undefined) reply(waiting, Effect.fail(error));
        reply(opened, Effect.fail(error));
      }
    }

    function settle(exit: Exit.Exit<InvocationAnswer | void, unknown>) {
      return Effect.sync(() => {
        if (!native) publish(exit);
        if (!handedOff) finish();
        else if (!hosted) active.delete(lifetime);
      });
    }

    function publishNative(exit: Exit.Exit<InvocationAnswer | void, unknown>): void {
      checkTime();
      if (stopped !== undefined) {
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
          const error = nativeFailure(exit.cause);
          // Work that honoured the shutdown fails with its exact reason; that is not late.
          if (stopped.reason !== "shutdown" || error !== stopped.signalReason)
            report(new Error(`Failure after revocation of ${label()}`, { cause: error }));
        }
        return;
      }
      answered = true;
      detach();
      publish(exit);
      projection.revoke();
    }

    function runNative(prepare: Effect.Effect<NativeInvocation, unknown>, call: Call) {
      abortForeign = projection.revoke;
      return Effect.suspend(() => {
        const requestScope = Scope.makeUnsafe();
        return Effect.gen(function* () {
          const live = Effect.suspend(() => {
            checkTime();
            return stopped === undefined ? Effect.void : Effect.interrupt;
          });
          function fence<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
            return Effect.onExit(work, () => Effect.sync(checkTime));
          }
          const plan = yield* prepare.pipe(fence);
          nativeStream = plan.stream;
          // An argv read can resolve its leaf after drain began.
          if (nativeStream && closingStreams) revokeLateStream();
          yield* live;
          const answer = yield* plan.run(call, control).pipe(fence);
          yield* live;
          if (answer.kind === "unary") return answer;
          const demand = yield* Queue.unbounded<Reply<IteratorResult<unknown>>>();
          const next = Effect.suspend(() => {
            if (stopped !== undefined) return Effect.fail(stopped.error);
            if (answered) return Effect.succeed(end);
            const ticket = Deferred.makeUnsafe<IteratorResult<unknown>, unknown>();
            Queue.offerUnsafe(demand, ticket);
            return observe(ticket);
          });
          reply(
            opened,
            Effect.succeed({
              kind: "stream",
              next,
              asIterable: () =>
                invocationIterable(next, () => {
                  cancel("disconnect", new Fault("cancelled", "Stream closed"));
                }),
            }),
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
        }).pipe(
          Scope.provide(requestScope),
          projection.provide,
          Effect.onExit((exit) =>
            // Select the reply and disarm its deadline before closing the request scope.
            Effect.sync(() => {
              publishNative(exit);
            }).pipe(
              Effect.andThen(Effect.suspend(() => Scope.close(requestScope, exit))),
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  report(
                    new Error(`Cleanup failed for ${label()}`, { cause: failureValue(cause) }),
                  );
                }),
              ),
            ),
          ),
        );
      });
    }

    function runLegacy(
      operation: Op,
      input: Effect.Effect<unknown, unknown>,
      facts: Omit<Invocation, "signal">,
    ) {
      const foreign = invocationSignal(() => stopped?.signalReason);
      abortForeign = () => {
        foreign.revoke();
        projection.revoke();
        // The foreign adapter owns its separately bounded iterator cleanup.
        if (handedOff) finish();
      };
      const call = { ...facts, signal: foreign.signal };
      return input.pipe(
        Effect.flatMap((payload) => {
          check();
          // Do not interrupt observation of an admitted legacy unary Promise: the lake joins
          // actual settlement, not the caller's already-revoked result.
          return Effect.tryPromise((_signal) =>
            projection.enter(() => operation.invoke(payload, context, call)),
          );
        }),
        Effect.map((result) => {
          check();
          if (!isStream(result)) return { kind: "unary", value: result } as const;
          if (hosted && closingStreams) {
            // Do not acquire the iterator or start its producer after admission closed.
            revokeLateStream();
            check();
          }
          const stream = legacyStream(result, {
            enter: (run) => projection.enter(run),
            signal: foreign.signal,
            checkTime,
            deadlineFault: () => (stopped?.reason === "deadline" ? stopped.error : undefined),
            close: () => {
              cancel("disconnect", new Fault("cancelled", "Stream closed"));
            },
            label: label(),
            report,
          });
          handedOff = true;
          return {
            kind: "stream",
            next: Effect.tryPromise((_signal) => stream.next()).pipe(
              Effect.catchTag("UnknownError", ({ cause }) => Effect.fail(cause)),
            ),
            asIterable: () => stream,
          } as const;
        }),
      );
    }

    function revokeLateStream(): void {
      const revoke = recordShutdown(lifetime);
      revoke?.abortForeign?.();
      revoke?.publishAndInterrupt();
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
      cancel("disconnect", disconnected(reason), reason);
    }
    function record(reason: Reason, error: Error, signalReason: unknown = error) {
      if (answered || finished || stopped !== undefined) return;
      stopped = { reason, error, signalReason };
      detach();
      return {
        abortForeign,
        publishAndInterrupt() {
          reply(terminal, Effect.fail(error));
          interruptNative?.();
        },
      };
    }
    function cancel(reason: Reason, error: Error, signalReason: unknown = error): void {
      const revoked = record(reason, error, signalReason);
      // For a caller deadline, publish the answer before notifying the foreign producer.
      revoked?.publishAndInterrupt();
      revoked?.abortForeign?.();
    }
    function finish(): void {
      finished = true;
      detach();
      projection.revoke();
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

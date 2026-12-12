import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  eventFrameSchema,
  legacyEventCodec,
  type EventDefinition as LegacyEvent,
  type EventFrame,
  type EventPhase,
  type LegacyEventData,
  type LegacyEventInput,
} from "../compat-r1.ts";
import { Fault, jsonSchema } from "../core/json.ts";
import { dispatchHooks, guardSynchronous, type Graph } from "../core/store.ts";
import { failureValue } from "./effect-bridge.ts";
import { legacyObserver } from "./invocation-interop.ts";
import type { Tx } from "./transaction.ts";

type Codec = Schema.ConstraintCodec<unknown, unknown>;

export interface EventDefinition<S extends Codec = Codec, P extends EventPhase = EventPhase> {
  readonly name: string;
  readonly phase: P;
  readonly schema: S;
}

export type EventHandle<P extends EventPhase = EventPhase> =
  | EventDefinition<Codec, P>
  | LegacyEvent<LegacyEvent["schema"], P>;
export type EventInput<H extends EventHandle> = H extends LegacyEvent
  ? LegacyEventInput<H>
  : EventData<H>;
export type EventData<H extends EventHandle> = H extends LegacyEvent
  ? LegacyEventData<H>
  : H extends EventDefinition
    ? H["schema"]["Type"]
    : never;

interface Registration<A> {
  readonly event: EventHandle;
  readonly snapshot: (data: unknown) => { readonly wire: unknown; copy(): A };
  readonly schema: () => unknown;
  readonly hooks: Set<(data: A, tx: Tx) => void>;
  readonly observers: Set<(data: A) => Effect.Effect<void>>;
}

interface Watcher {
  names: Set<string>;
  push(frame: EventFrame): void;
  close(): void;
}

const decodeJson = Schema.decodeUnknownSync(jsonSchema);

/** Native event definitions are inert and retain their identity across both author APIs. */
export function defineEvent<S extends Codec, P extends EventPhase>(
  definition: EventDefinition<S, P>,
): EventDefinition<S, P>;
/** Deprecated compatibility overload. Use an Effect Schema codec for new events. */
export function defineEvent<S extends LegacyEvent["schema"], P extends EventPhase>(
  definition: LegacyEvent<S, P>,
): LegacyEvent<S, P>;
export function defineEvent(definition: EventHandle): EventHandle {
  return definition;
}

/** One lake-local registry and publisher, shared by native and legacy handles. */
export class Events {
  private readonly registrations = new Map<
    string,
    Pick<Registration<unknown>, "event" | "schema">
  >();
  private readonly watchers = new Set<Watcher>();
  private closed = false;

  constructor(
    private readonly graph: Graph,
    private readonly now: () => number,
    private readonly report: (error: unknown) => void,
    private readonly enqueue: (action: Effect.Effect<void>) => void,
    private readonly withTx: (run: (tx: Tx) => void) => void,
  ) {}

  register(event: EventHandle): void {
    if (this.registrations.has(event.name))
      throw new Fault("collision", `Duplicate event: ${event.name}`);
    const codec =
      "ast" in event.schema
        ? nativeCodec(event.name, event.schema)
        : legacyEventCodec(event.schema);
    const registration: Registration<unknown> = {
      event,
      ...codec,
      hooks: new Set(),
      observers: new Set(),
    };
    this.registrations.set(event.name, registration);
  }

  onLegacy<H extends EventHandle>(event: H, handler: (data: EventData<H>) => unknown): () => void {
    return event.phase === "transactional"
      ? this.onEmit(event, (data) => {
          // The existing Context.graph is not a borrowed Tx. Async legacy hooks are invalid;
          // this can refuse their originating transaction, not revoke that permanent handle.
          this.graph[guardSynchronous](handler(data));
        })
      : this.on(event, (data) => legacyObserver(() => handler(data), this.report));
  }

  onEmit<H extends EventHandle>(
    event: H,
    handler: (data: EventData<H>, tx: Tx) => void,
  ): () => void {
    const { hooks } = this.registration(event);
    hooks.add(handler);
    return () => {
      hooks.delete(handler);
    };
  }

  on<H extends EventHandle>(
    event: H,
    handler: (data: EventData<H>) => Effect.Effect<void>,
  ): () => void {
    const { observers } = this.registration(event);
    observers.add(handler);
    return () => {
      observers.delete(handler);
    };
  }

  emit<H extends EventHandle>(event: H, data: NoInfer<EventInput<H>>): void {
    const registration = this.registration(event);
    if (event.phase === "transactional") {
      if (!this.graph.inTransaction)
        throw new Fault("event", `Transactional event requires graph.atomic: ${event.name}`);
      const payload = registration.snapshot(data);
      this.graph[dispatchHooks](() => {
        this.withTx((current) => {
          for (const hook of registration.hooks) hook(payload.copy(), current);
        });
      });
      return;
    }
    const payload = registration.snapshot(data);
    const frame = eventFrameSchema.parse({
      type: "event",
      event: event.name,
      at: this.now(),
      data: payload.wire,
    });
    this.graph.afterCommit(() => {
      this.enqueue(
        Effect.gen({ self: this }, function* () {
          for (const watcher of this.watchers)
            if (watcher.names.has(event.name)) watcher.push(frame);
          for (const observer of registration.observers) yield* observer(payload.copy());
        }),
      );
    });
  }

  list() {
    return [...this.registrations.values()].map(({ event }) => ({
      name: event.name,
      phase: event.phase,
    }));
  }

  show(name: string) {
    const registration = this.registrations.get(name);
    if (registration === undefined) throw new Fault("event", `Unknown event: ${name}`);
    return { name, phase: registration.event.phase, schema: decodeJson(registration.schema()) };
  }

  stream(names: string[], signal: AbortSignal): AsyncIterable<EventFrame> {
    const subscribe = Queue.dropping<EventFrame, unknown>(256).pipe(
      Effect.map((queue) => {
        signal.throwIfAborted();
        if (this.closed) return null;
        const selected =
          names.length > 0
            ? [...new Set(names)]
            : this.list()
                .filter((event) => event.phase === "afterCommit")
                .map((event) => event.name);
        for (const name of selected)
          if (this.registrations.get(name)?.event.phase !== "afterCommit")
            throw new Fault("event", `Expected a registered after-commit event: ${name}`);
        const fail = (error: unknown) => {
          this.watchers.delete(watcher);
          Queue.failCauseUnsafe(queue, Cause.fail(error));
          Queue.shutdownUnsafe(queue);
        };
        const abort = () => {
          fail(signal.reason);
        };
        const watcher: Watcher = {
          names: new Set(selected),
          close() {
            Queue.endUnsafe(queue);
            Queue.shutdownUnsafe(queue);
          },
          push(frame) {
            if (!Queue.offerUnsafe(queue, structuredClone(frame)))
              fail(
                new Fault("event-overflow", "Event consumer fell behind; reconnect and refetch"),
              );
          },
        };
        this.watchers.add(watcher);
        signal.addEventListener("abort", abort, { once: true });
        return {
          selected,
          queue,
          release: () => {
            this.watchers.delete(watcher);
            signal.removeEventListener("abort", abort);
            watcher.close();
          },
        };
      }),
    );
    return Stream.toAsyncIterable(
      Stream.unwrap(
        Effect.acquireRelease(subscribe, (subscription) =>
          Effect.sync(() => {
            subscription?.release();
          }),
        ).pipe(
          Effect.map((subscription) =>
            subscription === null
              ? Stream.empty
              : Stream.concat(
                  Stream.succeed<EventFrame>({ type: "ready", events: subscription.selected }),
                  Stream.fromEffectRepeat(Queue.take(subscription.queue)),
                ),
          ),
        ),
      ),
    );
  }

  close(): void {
    this.closed = true;
    for (const watcher of this.watchers) watcher.close();
    this.watchers.clear();
    this.registrations.clear();
  }

  private registration<H extends EventHandle>(event: H): Registration<EventData<H>> {
    const registration = this.registrations.get(event.name);
    if (!registeredFor(registration, event))
      throw new Fault("event", `Event handle is not registered in this lake: ${event.name}`);
    return registration;
  }
}

// The matching handle is the witness for the payload type in the heterogeneous registry.
function registeredFor<H extends EventHandle>(
  registration: Pick<Registration<unknown>, "event" | "schema"> | undefined,
  event: H,
): registration is Registration<EventData<H>> {
  return registration?.event === event;
}

function nativeCodec(name: string, schema: Codec) {
  const is = Schema.is(schema);
  const json = Schema.toCodecJson(schema);
  const encode = Schema.encodeUnknownSync(json);
  const decode = Schema.decodeUnknownSync(json);
  return {
    snapshot(data: unknown) {
      if (!is(data)) throw new Fault("validation", `Payload does not match the schema for ${name}`);
      const wire = structuredClone(encode(data));
      const copy = () => decode(structuredClone(wire));
      // Check the round trip before commit, not for the first time in the delivery queue.
      copy();
      return { wire, copy };
    },
    schema() {
      const { schema: document, definitions } = Schema.toJsonSchemaDocument(schema);
      return { ...document, $defs: definitions };
    },
  };
}

/** One post-commit worker; synchronous commits only append to its queue. */
export function observerDelivery(report: (error: unknown) => void) {
  const scope = Scope.makeUnsafe();
  const pending: Effect.Effect<void>[] = [];
  const available = Latch.makeUnsafe();
  const idle = Latch.makeUnsafe(true);
  // Leave the commit stack but keep the Promise queue's ordering relative to publishers.
  // Only the handoff uses a microtask; observers keep their normal Effect scheduler.
  const postCommitTurn = Effect.yieldNow.pipe(
    Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
  );
  let closed = false;
  const deliver = Effect.gen(function* () {
    for (;;) {
      yield* available.await;
      for (const action of pending.splice(0)) {
        yield* postCommitTurn;
        yield* action.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.sync(() => {
                report(new Error("Store event delivery failed", { cause: failureValue(cause) }));
              }),
          ),
        );
      }
      if (pending.length === 0) {
        available.closeUnsafe();
        idle.openUnsafe();
      }
    }
  });
  return {
    start: Scope.provide(scope)(FiberSet.make()).pipe(
      Effect.flatMap((fibers) => FiberSet.run(fibers, deliver)),
      Effect.asVoid,
    ),
    enqueue(this: void, action: Effect.Effect<void>) {
      if (closed) return;
      idle.closeUnsafe();
      pending.push(action);
      available.openUnsafe();
    },
    drain: idle.await,
    close: Effect.sync(() => {
      closed = true;
      pending.length = 0;
    }).pipe(Effect.andThen(Scope.close(scope, Exit.void)), Effect.ensuring(idle.open)),
  };
}

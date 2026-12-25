import { randomInt } from "node:crypto";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { eventOperation, nodesChanged } from "../compat-r1.ts";
import { Fault } from "../core/json.ts";
import { nodeId } from "../core/node-id.ts";
import { decodeNamedQuery, type NamedQuery } from "../core/query.ts";
import { Graph, type GraphEvent } from "../core/store.ts";
import type { Scheduler } from "../wakes/scheduler.ts";
import type { Clock } from "./clock.ts";
import { validateCommand } from "./command-line.ts";
import type { Context, Resource } from "./context.ts";
import { attemptFault, failureValue } from "./effect-bridge.ts";
import { Events, type EventData, type EventHandle, type EventInput } from "./event-delivery.ts";
import type { Bins } from "./executables.ts";
import { storeAccess, type StoreLake } from "./extension-definition.ts";
import { checkWork } from "./extension-lifetime.ts";
import { legacyObserver } from "./invocation-interop.ts";
import { primingRegistration } from "./operation-primers.ts";
import type { RegisteredOperation } from "./operations.ts";
import { createTransactions } from "./transaction.ts";

export const metaOps = new Set(["help", "about", "prime", "schema"]);

type PrimerAdditions = Parameters<Context[typeof primingRegistration]>[0];
type Subscriber = (event: GraphEvent) => Effect.Effect<void>;
const checkQueryName = Schema.decodeSync(Schema.NonEmptyString);

type RegistrationCallbacks = Pick<
  Context,
  | "register"
  | typeof primingRegistration
  | "registerQuery"
  | "namedQuery"
  | "queryCatalog"
  | "resource"
  | "subscribe"
  | "registerEvent"
  | "on"
  | "emit"
  | "bin"
>;

/** Collects ops, queries, resources, store subscribers, events and bins until registration closes. */
export function createRegistrations(options: {
  bins: Bins;
  graph: Graph;
  clock: Clock;
  scheduler: Scheduler;
  report: (error: unknown) => void;
  enqueue: (action: Effect.Effect<void>) => void;
  collecting: () => void;
  validate: {
    opName(name: string): void;
  };
}): {
  bins: Bins;
  events: Events;
  ops: ReadonlyMap<string, RegisteredOperation>;
  register(this: void, op: RegisteredOperation): void;
  resources: readonly Resource[];
  publish(event: GraphEvent): void;
  revokeStoreObservers(): void;
  extensionStore(name: string, scope: Scope.Scope): Effect.Effect<StoreLake>;
  primerAdditions(): PrimerAdditions | undefined;
  callbacks: RegistrationCallbacks;
} {
  const { bins, clock, collecting, graph, validate, report, enqueue, scheduler } = options;
  const now = () => clock.now();
  // Legacy emits enter the current Graph transaction through this adapter; a native Tx emits
  // through the same registry. Neither side opens a separate store or publisher.
  const events: Events = new Events(graph, now, report, enqueue, (run) => {
    transactions.inTransaction(run);
  });
  const transactions = createTransactions(
    graph,
    now,
    (event, data) => {
      events.emit(event, data);
    },
    scheduler,
  );
  const hostAuthority = Symbol("lake owner");
  const ops = new Map<string, RegisteredOperation>();
  const queries = new Map<string, NamedQuery>();
  const resources: Resource[] = [];
  const subscribers = new Set<Subscriber>();
  let primerAdditions: PrimerAdditions | undefined;
  const nativeSubscriptions: Array<() => void> = [];
  let observersRevoked = false;

  return {
    bins,
    events,
    ops,
    resources,
    publish(event) {
      enqueue(
        Effect.gen(function* () {
          for (const subscriber of subscribers) yield* subscriber(event);
        }),
      );
    },
    revokeStoreObservers() {
      observersRevoked = true;
      for (const unsubscribe of nativeSubscriptions) unsubscribe();
      nativeSubscriptions.length = 0;
    },
    extensionStore,
    register,
    primerAdditions: () => primerAdditions,
    callbacks: {
      register,
      [primingRegistration]: (additions) => {
        collecting();
        if (primerAdditions !== undefined)
          throw new Fault("collision", "Priming configuration is already registered");
        primerAdditions = additions;
      },
      registerQuery,
      namedQuery: (name) => queries.get(name),
      queryCatalog: () => Object.fromEntries(queries),
      resource: (resource) => {
        collecting();

        resources.push(resource);
      },
      subscribe: (handler) => {
        collecting();

        subscribers.add((event) => legacyObserver(() => handler(event), report));
      },
      registerEvent,
      on: <H extends EventHandle>(handle: H, handler: (data: EventData<H>) => unknown) =>
        events.onLegacy(handle, handler),
      emit: <H extends EventHandle>(handle: H, data: NoInfer<EventInput<H>>) => {
        events.emit(handle, data);
      },
      bin: (name, bin) => {
        collecting();

        bins.register(name, bin);
      },
    },
  };

  function register(op: RegisteredOperation): void {
    collecting();
    validate.opName(op.name);
    if (ops.has(op.name) || metaOps.has(op.name))
      throw new Fault("collision", `Duplicate op: ${op.name}`);
    ops.set(op.name, op.cli === undefined ? op : { ...op, cli: validateCommand(op.cli) });
  }

  function registerQuery(name: string, query: NamedQuery): void {
    collecting();
    checkQueryName(name);
    if (queries.has(name)) throw new Fault("collision", `Duplicate query: ${name}`);
    queries.set(name, decodeNamedQuery(query));
  }

  function registerEvent(handle: EventHandle): void {
    collecting();
    events.register(handle);
  }

  function extensionStore(name: string, scope: Scope.Scope) {
    return Effect.gen(function* () {
      const authority = Symbol(name);
      const fibers = yield* Scope.provide(scope)(FiberSet.make());
      function observe(label: string, run: () => Effect.Effect<void, Fault>): Effect.Effect<void> {
        const work = Effect.suspend(() => (observersRevoked ? Effect.void : run())).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.sync(() => {
                  report(new Error(`${name}: ${label}`, { cause: failureValue(cause) }));
                }),
          ),
        );
        return FiberSet.run(fibers, work).pipe(
          Effect.flatMap((fiber) => Fiber.await(fiber)),
          Effect.asVoid,
        );
      }
      const access: StoreLake[typeof storeAccess] = {
        read: transactions.read,
        write: (body) => transactions.write(authority, body),
        report,
        emit: (handle, data) => {
          events.emit(handle, data);
        },
        host: {
          read: transactions.read,
          write: (body) => transactions.write(hostAuthority, body),
        },
      };
      return {
        [storeAccess]: access,
        read: (body) => attemptFault(() => access.read(body)),
        write: (body) =>
          attemptFault(() => {
            checkWork();
            return access.write(body);
          }),
        join: (tx, body) => transactions.join(authority, tx, body),
        guard(check) {
          collecting();
          graph.protect((changes, writer) => {
            if (writer === authority) return;
            for (const change of changes) transactions.read(check.bind(undefined, change));
          });
        },
        query: registerQuery,
        event: registerEvent,
        emit: (handle, data) => {
          checkWork();
          events.emit(handle, data);
        },
        on(handle, listener) {
          collecting();
          nativeSubscriptions.push(
            events.on(handle, (data) => observe(handle.name, () => listener(data))),
          );
        },
        onEmit(handle, listener) {
          collecting();
          nativeSubscriptions.push(
            events.onEmit(handle, (data, tx) => {
              transactions.join(authority, tx, listener.bind(undefined, data));
            }),
          );
        },
        onCommit(listener) {
          collecting();
          const subscriber: Subscriber = ({ changes }) =>
            observe("graph/committed", () => listener(changes));
          subscribers.add(subscriber);
          nativeSubscriptions.push(() => {
            subscribers.delete(subscriber);
          });
        },
      } satisfies StoreLake;
    });
  }
}

export function constructStore(
  database: string,
  clock: Clock,
  publish: (event: GraphEvent) => void,
  report: (error: unknown) => void,
): Graph {
  return new Graph(
    database,
    () => nodeId(randomInt),
    () => clock.now(),
    publish,
    report,
  );
}

export function registerStoreEvents(context: Context, events: Events): void {
  context.register(eventOperation(events));
  context.registerEvent(nodesChanged);
  context.subscribe((event) => {
    const ids = new Set<string>();
    for (const change of event.changes) {
      if (change.kind !== "node") continue;
      const node = change.after ?? change.before;
      if (node?.reference === null) ids.add(node.id);
    }
    if (ids.size > 0) context.emit(nodesChanged, { ids: [...ids].toSorted() });
  });
}

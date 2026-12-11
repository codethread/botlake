import { randomInt } from "node:crypto";

import { Fault } from "../core/json.ts";
import { nodeId } from "../core/node-id.ts";
import type { NamedQuery } from "../core/query.ts";
import { Graph, type GraphEvent } from "../core/store.ts";
import type { Bins } from "./bins.ts";
import { validateCommand } from "./cli.ts";
import type { Clock } from "./clock.ts";
import type { Context, Op, Resource } from "./context.ts";
import { Events, nodesChanged } from "./events.ts";
import { primingRegistration } from "./priming.ts";

export const metaOps = new Set(["help", "about", "prime", "schema"]);

type PrimerAdditions = Parameters<Context[typeof primingRegistration]>[0];
type Subscriber = Parameters<Context["subscribe"]>[0];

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
  report: (error: unknown) => void;
  enqueue: (action: () => Promise<void>) => void;
  collecting: () => void;
  validate: {
    opName(name: string): void;
    queryName(name: string): void;
    query(query: NamedQuery): NamedQuery;
  };
}): {
  bins: Bins;
  events: Events;
  ops: ReadonlyMap<string, Op>;
  resources: readonly Resource[];
  subscribers: readonly Subscriber[];
  primerAdditions(): PrimerAdditions | undefined;
  callbacks: RegistrationCallbacks;
} {
  const { bins, collecting, validate } = options;
  const events = new Events(options.graph, options.clock, options.report, options.enqueue);
  const ops = new Map<string, Op>();
  const queries = new Map<string, NamedQuery>();
  const resources: Resource[] = [];
  const subscribers: Subscriber[] = [];
  let primerAdditions: PrimerAdditions | undefined;

  return {
    bins,
    events,
    ops,
    resources,
    subscribers,
    primerAdditions: () => primerAdditions,
    callbacks: {
      register: (op) => {
        collecting();
        validate.opName(op.name);
        if (ops.has(op.name) || metaOps.has(op.name))
          throw new Fault("collision", `Duplicate op: ${op.name}`);

        ops.set(op.name, op.cli === undefined ? op : { ...op, cli: validateCommand(op.cli) });
      },
      [primingRegistration]: (additions) => {
        collecting();
        if (primerAdditions !== undefined)
          throw new Fault("collision", "Priming configuration is already registered");
        primerAdditions = additions;
      },
      registerQuery: (name, query) => {
        collecting();
        validate.queryName(name);
        if (queries.has(name)) throw new Fault("collision", `Duplicate query: ${name}`);

        queries.set(name, validate.query(query));
      },
      namedQuery: (name) => queries.get(name),
      queryCatalog: () => Object.fromEntries(queries),
      resource: (resource) => {
        collecting();

        resources.push(resource);
      },
      subscribe: (handler) => {
        collecting();

        subscribers.push(handler);
      },
      registerEvent: (event) => {
        collecting();
        events.register(event);
      },
      on: (event, handler) => events.on(event, handler),
      emit: (event, data) => {
        events.emit(event, data);
      },
      bin: (name, bin) => {
        collecting();

        bins.register(name, bin);
      },
    },
  };
}

export function constructStore(
  database: string,
  clock: Clock,
  publish: (event: GraphEvent) => void,
): Graph {
  return new Graph(
    database,
    () => nodeId(randomInt),
    () => clock.now(),
    publish,
  );
}

export function registerStoreEvents(context: Context, events: Events): void {
  context.register(events.operations());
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

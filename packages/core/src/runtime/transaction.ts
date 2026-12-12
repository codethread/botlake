import type { SQLQueryBindings } from "bun:sqlite";

import { Fault } from "../core/json.ts";
import { guardSynchronous, requireOpenTransaction, type Graph } from "../core/store.ts";
import type { WakeDefinition } from "../wakes/definition.ts";
import type { Scheduler } from "../wakes/scheduler.ts";
import type { EventHandle, EventInput } from "./event-delivery.ts";
import { refuseTransactionControl } from "./transaction-sql.ts";

type ReadMethods = "show" | "list" | "all" | "count" | "edges" | "edge" | "reference" | "lakeId";
type WriteMethods =
  | "add"
  | "update"
  | "setAttributes"
  | "archive"
  | "connect"
  | "disconnect"
  | "note"
  | "declareAcyclic";

type ReadGraph = Pick<Graph, ReadMethods>;
type WriteGraph = Pick<Graph, ReadMethods | WriteMethods>;

interface ReadStatement {
  all(...bindings: SQLQueryBindings[]): unknown[];
  get(...bindings: SQLQueryBindings[]): unknown;
}

interface WriteStatement extends ReadStatement {
  run(...bindings: SQLQueryBindings[]): ReturnType<Graph["db"]["run"]>;
}

export interface ReadTx {
  readonly graph: ReadGraph;
  readonly db: { query(sql: string): ReadStatement };
  /** The lake clock, sampled when the body is entered. */
  readonly now: number;
}

export interface Tx extends ReadTx {
  readonly graph: WriteGraph;
  readonly db: { query(sql: string): WriteStatement; run: Graph["db"]["run"] };
  readonly wakes: {
    /** Persist a wake, replacing any under the same key. It commits with this transaction. */
    schedule<I>(
      key: string,
      at: number,
      wake: WakeDefinition<I, unknown>,
      payload: NoInfer<I>,
    ): void;
    cancel(key: string): boolean;
  };
  emit<H extends EventHandle>(event: H, data: NoInfer<EventInput<H>>): void;
}

/** Reject every deferred member of a union, not just a directly inferred async return. */
export type Settled<A> = [
  Extract<A, PromiseLike<unknown> | { readonly "~effect/Effect": unknown }>,
] extends [never]
  ? unknown
  : "A transaction cannot wait: return a plain value";

type Emit = <H extends EventHandle>(event: H, data: NoInfer<EventInput<H>>) => void;

export function createTransactions(
  graph: Graph,
  now: () => number,
  emit: Emit,
  scheduler: Scheduler,
) {
  let current: Tx | undefined;

  function read<A>(body: (tx: ReadTx) => A): A {
    return graph[guardSynchronous](body(views(false)));
  }

  function enter<A>(body: (tx: Tx) => A): A {
    const previous = current;
    const check = () => {
      if (current !== tx) throw new Fault("transaction", "Transaction capability is not active");
      graph[requireOpenTransaction]();
    };
    const view = views(true, check, previous?.now);
    const tx: Tx = {
      now: view.now,
      graph: {
        ...view.graph,
        add: view.wrap(graph.add.bind(graph)),
        update: view.wrap(graph.update.bind(graph)),
        setAttributes: view.wrap(graph.setAttributes.bind(graph)),
        archive: view.wrap(graph.archive.bind(graph)),
        connect: view.wrap(graph.connect.bind(graph)),
        disconnect: view.wrap(graph.disconnect.bind(graph)),
        note: view.wrap(graph.note.bind(graph)),
        declareAcyclic: view.wrap(graph.declareAcyclic.bind(graph)),
      },
      db: {
        query: view.db.query,
        run(sql, ...bindings) {
          check();
          refuseTransactionControl(sql, "script");
          return graph.db.run(sql, ...bindings);
        },
      },
      wakes: {
        schedule(key, at, wake, payload) {
          check();
          scheduler.scheduleWake(key, at, wake, payload);
        },
        cancel(key) {
          check();
          return scheduler.cancel(key);
        },
      },
      emit(event, data) {
        check();
        emit(event, data);
      },
    };
    current = tx;
    try {
      return body(tx);
    } finally {
      current = previous;
    }
  }

  function write<A>(authority: symbol, body: (tx: Tx) => A): A {
    return graph.atomic(() => enter(body), authority);
  }

  function join<A>(authority: symbol, tx: Tx, body: (tx: Tx) => A): A {
    if (current === undefined || current !== tx)
      throw new Fault("transaction", "Join requires this lake's active transaction");
    return write(authority, body);
  }

  return {
    read,
    write,
    join,
    inTransaction(run: (tx: Tx) => void) {
      if (current === undefined) enter(run);
      else run(current);
    },
  };

  function views(writable: boolean, check?: () => void, at = now()) {
    const wrap = <Args extends unknown[], Result>(method: (...args: Args) => Result) =>
      check === undefined
        ? method
        : (...args: Args) => {
            check();
            return method(...args);
          };
    const readGraph = {
      lakeId: graph.lakeId,
      show: wrap(graph.show.bind(graph)),
      list: wrap(graph.list.bind(graph)),
      all: wrap(graph.all.bind(graph)),
      count: wrap(graph.count.bind(graph)),
      edges: wrap(graph.edges.bind(graph)),
      edge: wrap(graph.edge.bind(graph)),
      reference: wrap(graph.reference.bind(graph)),
    };
    const query = (sql: string): WriteStatement => {
      check?.();
      refuseTransactionControl(sql, "statement");
      const statement = graph.db.query<unknown, SQLQueryBindings[]>(sql);
      if (!writable && !statement.readonly)
        throw new Fault("transaction", "Read callback requires read-only SQL");
      return {
        all: wrap((...bindings: SQLQueryBindings[]) => statement.all(...bindings)),
        get: wrap((...bindings: SQLQueryBindings[]) => statement.get(...bindings)),
        run: wrap((...bindings: SQLQueryBindings[]) => statement.run(...bindings)),
      };
    };
    return { graph: readGraph, db: { query }, now: at, wrap };
  }
}

import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defineEvent as legacyEvent,
  defineExtension,
  Fault,
  isStream,
  q,
  Runtime,
  type Lake,
} from "@botlake/core";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { z } from "zod";

import { rejected } from "../../../../tests/blackbox/assert.ts";
// 456 moves this constructor to the package entry; the R1 root defineEvent is still Zod here.
import { defineEvent } from "../../src/runtime/event-delivery.ts";
import type { Tx } from "../../src/runtime/transaction.ts";
import { hiddenHook } from "./deferred-hook.js";

const announced = defineEvent({
  name: "probe.announced",
  phase: "afterCommit",
  schema: Schema.String,
});
const legacyAnnounced = legacyEvent({
  name: "probe.legacy-announced",
  phase: "afterCommit",
  schema: z.string(),
});
const hook = defineEvent({ name: "probe.hook", phase: "transactional", schema: Schema.String });
const legacyHook = legacyEvent({
  name: "probe.legacy-hook",
  phase: "transactional",
  schema: z.string(),
});

export async function guardsAndJoin() {
  const runtime = new Runtime({ database: ":memory:" });
  const provider = Promise.withResolvers<Lake>();
  const caller = Promise.withResolvers<Lake>();
  const observed: string[] = [];
  const refused = new Fault("protected", "The provider owns its rows", { title: "protected" });
  const unexpected = new Error("Unexpected guard exception");
  try {
    await runtime.start([
      defineExtension({
        name: "provider",
        activate(lake) {
          provider.resolve(lake);
          lake.guard((change) => {
            if (change.kind !== "node") return;
            if (change.after?.title === "protected") throw refused;
            if (change.after?.title === "defect") throw unexpected;
          });
          lake.event(announced);
          lake.on(announced, (title) =>
            Effect.sync(() => {
              observed.push(title);
            }),
          );
        },
      })(),
      defineExtension({
        name: "caller",
        activate(lake) {
          caller.resolve(lake);
        },
      })(),
    ]);
    const own = await provider.promise;
    const other = await caller.promise;
    const result = await Effect.runPromise(
      other
        .write((tx) => {
          tx.graph.add({ title: "plain" });
          own.join(tx, (same) => same.graph.add({ title: "protected" }));
          tx.emit(announced, "rollback");
          tx.graph.add({ title: "protected" });
        })
        .pipe(
          Effect.catchTag("Fault", (fault) =>
            other.read(({ graph }) => ({ fault, count: graph.count() })),
          ),
        ),
    );
    expect(result).toEqual({ fault: refused, count: 0 });
    expect(result).toMatchObject({ fault: { code: "protected", details: { title: "protected" } } });
    await runtime.drain();
    expect(observed).toEqual([]);

    const defect = await Effect.runPromiseExit(
      other
        .write((tx) => {
          tx.graph.add({ title: "plain" });
          tx.graph.add({ title: "defect" });
        })
        .pipe(Effect.catchTag("Fault", () => Effect.void)),
    );
    expect(
      Exit.isFailure(defect) && Cause.hasDies(defect.cause) && Cause.squash(defect.cause),
    ).toBe(unexpected);
    expect(runtime.graph.all()).toEqual([]);

    let exited: Tx | undefined;
    await Effect.runPromise(
      other.write((tx) => {
        exited = tx;
        tx.graph.add({ title: "plain" });
        own.join(tx, (same) => same.graph.add({ title: "protected" }));
        tx.emit(announced, "committed");
      }),
    );
    await runtime.drain();
    expect(
      runtime.graph
        .all()
        .map(({ title }) => title)
        .toSorted(),
    ).toEqual(["plain", "protected"]);
    expect(observed).toEqual(["committed"]);
    if (exited === undefined) throw new Error("Transaction did not run");
    const escaped = exited;
    expect(() => own.join(escaped, () => null)).toThrow("active transaction");
  } finally {
    await runtime.stop();
  }
}

export async function orderedDelivery() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = Promise.withResolvers<Lake>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<void>();
  const seen: string[] = [];
  const observerError = new Error("observer defect");
  try {
    await runtime.start([
      defineExtension({
        name: "native-events",
        activate(lake) {
          native.resolve(lake);
          lake.event(announced);
          lake.event(hook);
          lake.onEmit(hook, (title, tx) => {
            tx.graph.add({ title });
          });
          lake.onCommit((changes) =>
            Effect.sync(() => {
              seen.push(`commit:${changes.length}`);
            }),
          );
        },
      })(),
      {
        name: "legacy-events",
        requires: ["native-events"],
        activate(ctx) {
          ctx.registerEvent(legacyAnnounced);
          ctx.registerEvent(legacyHook);
          ctx.on(announced, (title) => {
            seen.push(`legacy:${title}`);
          });
          ctx.on(legacyHook, (title) => {
            ctx.graph.add({ title });
          });
        },
      },
      defineExtension({
        name: "native-observers",
        requires: { legacy: { name: "legacy-events", activate() {} } },
        activate(lake) {
          lake.on(legacyAnnounced, (title) =>
            Effect.gen(function* () {
              seen.push(`native:${title}`);
              if (title === "first") {
                entered.resolve();
                yield* Effect.tryPromise((_signal) => release.promise).pipe(Effect.orDie);
                throw observerError;
              }
              if (title === "park") {
                parked.resolve();
                return yield* Effect.never.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      cancelled.resolve();
                    }),
                  ),
                );
              }
            }),
          );
          lake.onEmit(legacyHook, (title, tx) => {
            tx.graph.add({ title: `${title} by native` });
          });
        },
      })(),
    ]);
    const lake = await native.promise;
    runtime.graph.atomic(() => {
      runtime.context.emit(hook, "old to new hook");
    });
    await Effect.runPromise(
      lake.write((tx) => {
        tx.emit(legacyHook, "new to old hook");
        tx.emit(legacyAnnounced, "first");
        tx.emit(announced, "second");
      }),
    );
    await entered.promise;
    expect(seen).toEqual(["commit:1", "commit:2", "native:first"]);
    expect(
      runtime.graph
        .all()
        .map(({ title }) => title)
        .toSorted(),
    ).toEqual(["new to old hook", "new to old hook by native", "old to new hook"]);
    release.resolve();
    await runtime.drain();
    expect(seen).toEqual(["commit:1", "commit:2", "native:first", "legacy:second"]);
    expect(runtime.errors).toEqual([
      expect.objectContaining({
        message: "native-observers: probe.legacy-announced",
        cause: observerError,
      }),
    ]);
    expect(await runtime.invoke("events", { command: "show", name: announced.name })).toMatchObject(
      {
        name: announced.name,
        schema: { type: "string" },
      },
    );

    const stream = await runtime.invoke("events", { command: "stream", events: [announced.name] });
    if (!isStream(stream)) throw new Error("Expected an event stream");
    const iterator = stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({
      value: { type: "ready", events: [announced.name] },
    });
    lake.emit(announced, "wire v1");
    expect(await iterator.next()).toMatchObject({
      value: { type: "event", event: announced.name, data: "wire v1" },
    });
    runtime.context.emit(legacyAnnounced, "park");
    await parked.promise;
    const blocked = iterator.next();
    await runtime.stop();
    await cancelled.promise;
    expect(await blocked).toMatchObject({ done: true });
  } finally {
    release.resolve();
    await runtime.stop();
  }
}

export async function hiddenResults() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = Promise.withResolvers<Lake>();
  const seen: string[] = [];
  try {
    await runtime.start([
      defineExtension({
        name: "hidden-results",
        activate(lake) {
          native.resolve(lake);
          lake.event(announced);
          lake.event(hook);
          lake.on(announced, (s) =>
            Effect.sync(() => {
              seen.push(s);
            }),
          );
          lake.onEmit(
            hook,
            hiddenHook(() => Effect.void),
          );
        },
      })(),
    ]);
    const lake = await native.promise;
    expect(await rejected(Effect.runPromise(lake.read((): unknown => Effect.void)))).toMatchObject({
      code: "transaction",
      message: "Graph callbacks must be synchronous",
    });
    await Effect.runPromise(
      lake.write(({ db }) => {
        db.run("CREATE TABLE marks (value TEXT)");
      }),
    );
    const insert = (tx: Tx, title: string) => {
      tx.db.query("INSERT INTO marks VALUES (?)").run(title);
      tx.graph.add({ title });
      tx.emit(announced, title);
    };
    expect(
      await rejected(
        Effect.runPromise(
          lake.write((tx): unknown => {
            insert(tx, "no commit");
            return Effect.void;
          }),
        ),
      ),
    ).toMatchObject({ code: "transaction", message: "Graph callbacks must be synchronous" });
    expect(
      await rejected(
        Effect.runPromise(
          lake.write((tx) => {
            insert(tx, "no hook commit");
            tx.emit(hook, "invalid hook");
          }),
        ),
      ),
    ).toMatchObject({
      code: "transaction",
      message: "Graph callbacks must be synchronous",
    });
    const continuation = Promise.withResolvers<unknown>();
    expect(
      await rejected(
        Effect.runPromise(
          lake.write((tx): unknown => {
            insert(tx, "async prefix");
            const statement = tx.db.query("INSERT INTO marks VALUES (?)");
            return Promise.resolve().then(() => {
              try {
                statement.run("async suffix");
                continuation.resolve("unexpectedly wrote");
              } catch (error) {
                continuation.resolve(error);
              }
            });
          }),
        ),
      ),
    ).toMatchObject({ code: "transaction" });
    expect(await continuation.promise).toMatchObject({
      code: "transaction",
      message: "Transaction capability is not active",
    });
    await runtime.drain();
    expect(seen).toEqual([]);
    expect(runtime.graph.all()).toEqual([]);
    expect(
      await Effect.runPromise(lake.read(({ db }) => db.query("SELECT value FROM marks").all())),
    ).toEqual([]);
  } finally {
    await runtime.stop();
  }
}

export async function nonBlockingRead() {
  const dir = await mkdtemp(join(tmpdir(), "botlake-store-"));
  const database = join(dir, "lake.sqlite");
  const runtime = new Runtime({ database });
  const native = Promise.withResolvers<Lake>();
  const writer = new Database(database, { strict: true });
  const named = { description: "A committed node", where: q.eq("title", "committed"), params: [] };
  try {
    await runtime.start([
      defineExtension({
        name: "read-probe",
        activate(lake) {
          native.resolve(lake);
          lake.query("committed-nodes", named);
        },
      })(),
    ]);
    const lake = await native.promise;
    await Effect.runPromise(lake.write(({ graph }) => graph.add({ title: "committed" })));
    runtime.graph.db.run("PRAGMA busy_timeout = 0");
    writer.run("BEGIN IMMEDIATE");
    writer.run("UPDATE nodes SET title = 'uncommitted'");
    const registered = runtime.context.namedQuery("committed-nodes");
    if (registered === undefined) throw new Error("Expected the registered query");
    expect(registered).toEqual(named);
    expect(runtime.context.queryCatalog()).toEqual({ "committed-nodes": named });
    expect(
      await Effect.runPromise(
        lake.read(({ graph, db }) => ({
          count: graph.count({ where: registered.where }),
          titles: db.query("SELECT title FROM nodes").all(),
        })),
      ),
    ).toEqual({ count: 1, titles: [{ title: "committed" }] });
    expect(
      await rejected(
        Effect.runPromise(
          lake.read(({ db }) =>
            db.query("UPDATE nodes SET title = 'not a read' RETURNING title").get(),
          ),
        ),
      ),
    ).toMatchObject({ code: "transaction", message: "Read callback requires read-only SQL" });
  } finally {
    writer.close();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function caughtHookRefusal() {
  const runtime = new Runtime({ database: ":memory:" });
  const observed: string[] = [];
  const rejection = new Error("Foreign hook rejected");
  const legacyRejection = new Error("Foreign graph callback rejected");
  const native = storeProbe("deferred-hook", (lake) => {
    lake.event(hook);
    lake.event(announced);
    lake.on(announced, (value) =>
      Effect.sync(() => {
        observed.push(value);
      }),
    );
    lake.onEmit(
      hook,
      hiddenHook((value: string, tx: Tx) => {
        tx.graph.add({ title: "hook prefix" });
        tx.emit(announced, "hook publication");
        return value === "promise" ? Promise.reject(rejection) : Effect.void;
      }),
    );
  });
  try {
    await runtime.start([native.selected]);
    const lake = await native.handle;
    for (const value of ["effect", "promise"]) {
      const caught: unknown[] = [];
      const refusal = await rejected(
        Effect.runPromise(
          lake.write((tx) => {
            tx.graph.add({ title: "caller prefix" });
            tx.emit(announced, "caller publication");
            try {
              tx.emit(hook, value);
            } catch (error) {
              caught.push(error);
            }
            tx.graph.add({ title: "caller suffix" });
          }),
        ),
      );
      expect(caught).toEqual([refusal]);
      expect(refusal).toMatchObject({
        code: "transaction",
        message: "Graph callbacks must be synchronous",
      });
      expect(runtime.graph.all()).toEqual([]);
    }
    expect(() => runtime.graph.atomic(() => Promise.reject(legacyRejection))).toThrow(
      "Graph callbacks must be synchronous",
    );
    await runtime.drain();
    expect(observed).toEqual([]);
    expect(runtime.errors).toEqual([rejection, legacyRejection]);
    await Effect.runPromise(lake.write((tx) => tx.graph.add({ title: "next transaction" })));
    expect(runtime.graph.all().map(({ title }) => title)).toEqual(["next transaction"]);
  } finally {
    await runtime.stop();
  }
}

export async function hookAuthority() {
  const runtime = new Runtime({ database: ":memory:" });
  const owner = storeProbe("emitter", (lake) => {
    lake.event(hook);
    lake.guard((change) => {
      if (change.kind === "node" && change.after?.title === "emitter-owned")
        throw new Fault("protected", "Only the emitter owns this row");
    });
  });
  try {
    const listener = storeProbe("subscriber", (lake) => {
      lake.guard((change) => {
        if (change.kind === "node" && change.after?.title === "subscriber-owned")
          throw new Fault("protected", "Only the subscriber owns this row");
      });
      lake.onEmit(hook, (title, tx) => {
        // Read the emitter's uncommitted prefix.
        expect(tx.graph.count()).toBe(1);
        tx.graph.add({ title });
      });
    });
    await runtime.start([owner.selected, listener.selected]);
    const lake = await owner.handle;
    const emit = (title: string) =>
      Effect.runPromise(
        lake.write((tx) => {
          tx.graph.add({ title: "emitter prefix" });
          tx.emit(hook, title);
        }),
      );
    expect(await rejected(emit("emitter-owned"))).toMatchObject({
      code: "protected",
      message: "Only the emitter owns this row",
    });
    expect(runtime.graph.all()).toEqual([]);
    await emit("subscriber-owned");
    expect(
      runtime.graph
        .all()
        .map(({ title }) => title)
        .toSorted(),
    ).toEqual(["emitter prefix", "subscriber-owned"]);
  } finally {
    await runtime.stop();
  }
}

export async function sqlCannotControlTransaction() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = storeProbe("sql-control", () => {});
  try {
    await runtime.start([native.selected]);
    const lake = await native.handle;
    for (const sql of [
      "-- COMMIT is not a comment after LF\n; /* skip ; */ CoMmIt",
      "\uFEFF EnD TRANSACTION;",
      " /* prefix */ RoLlBaCk",
      "SaVePoInT inner_savepoint",
      "ReLeAsE inner_savepoint",
      "BeGiN",
    ]) {
      const sources = [
        (tx: Tx) => tx.db.query(sql).get(),
        (tx: Tx) => tx.db.run(sql),
        () => Effect.runSync(lake.read(({ db }) => db.query(sql).all())),
      ];
      for (const execute of sources) {
        const refusal = await rejected(
          Effect.runPromise(
            lake.write((tx) => {
              tx.graph.add({ title: "must roll back" });
              execute(tx);
              throw new Fault("fixture", "SQL reached the connection");
            }),
          ),
        );
        expect(refusal).toMatchObject({
          code: "transaction",
          message: "Transaction control is not allowed in callback SQL",
        });
        expect(runtime.graph.all()).toEqual([]);
      }
    }
    expect(
      await rejected(
        Effect.runPromise(
          lake.write((tx) => {
            tx.graph.add({ title: "must roll back" });
            tx.db.run("SELECT ? AS value; -- trailing command\n cOmMiT", ["test"]);
            throw new Fault("fixture", "SQL reached the connection");
          }),
        ),
      ),
    ).toMatchObject({
      code: "transaction",
      message: "Transaction control is not allowed in callback SQL",
    });
    expect(runtime.graph.all()).toEqual([]);
    // Scripts still support ordinary multi-statement DDL. Quoted semicolons, keywords and a
    // trigger's BEGIN/END are not top-level transaction control.
    await Effect.runPromise(
      lake.write(({ db }) => {
        db.run(`
        CREATE TABLE items (value TEXT);
        CREATE TABLE audit (value TEXT);
        CREATE TRIGGER track AFTER INSERT ON items BEGIN
          INSERT INTO audit VALUES ('literal; ROLLBACK;');
        END;
        INSERT INTO items VALUES ('data');
      `);
      }),
    );
    expect(
      await Effect.runPromise(lake.read(({ db }) => db.query("SELECT value FROM audit").all())),
    ).toEqual([{ value: "literal; ROLLBACK;" }]);
  } finally {
    await runtime.stop();
  }
}

export async function sqlRollbackFencesTheRestOfTheWrite() {
  const runtime = new Runtime({ database: ":memory:" });
  const native = storeProbe("sql-rollback", () => {});
  try {
    await runtime.start([native.selected]);
    const lake = await native.handle;
    await Effect.runPromise(
      lake.write(({ db }) => {
        db.run(`
        CREATE TABLE marks (value TEXT PRIMARY KEY);
        INSERT INTO marks VALUES ('seed');
        CREATE TRIGGER abort_insert BEFORE INSERT ON marks WHEN NEW.value = 'abort' BEGIN
          SELECT RAISE(ROLLBACK, 'intentional rollback');
        END;
      `);
      }),
    );
    for (const sql of [
      "INSERT OR ROLLBACK INTO marks VALUES ('seed')",
      "INSERT INTO marks VALUES ('abort')",
    ]) {
      const refusal = await rejected(
        Effect.runPromise(
          lake.write((tx) => {
            tx.graph.add({ title: "graph prefix" });
            tx.db.run("INSERT INTO marks VALUES ('sql prefix')");
            const cached = tx.db.query("INSERT INTO marks VALUES ('cached suffix')");
            expect(() => tx.db.run(sql)).toThrow();
            for (const suffix of [
              () => tx.graph.add({ title: "graph suffix" }),
              () => runtime.graph.add({ title: "legacy graph suffix" }),
              () => cached.run(),
              () => tx.db.run("INSERT INTO marks VALUES ('sql suffix')"),
            ]) {
              try {
                suffix();
              } catch {
                // Deliberately catch the refusal and let the body return to Graph.atomic.
              }
            }
          }),
        ),
      );
      expect(runtime.graph.all()).toEqual([]);
      expect(
        await Effect.runPromise(lake.read(({ db }) => db.query("SELECT value FROM marks").all())),
      ).toEqual([{ value: "seed" }]);
      expect(refusal).toMatchObject({
        code: "transaction",
        message: "SQLite ended the active graph transaction",
      });
    }
    await Effect.runPromise(lake.write((tx) => tx.graph.add({ title: "next write" })));
    expect(runtime.graph.count()).toBe(1);
  } finally {
    await runtime.stop();
  }
}

export async function revokeBeforeFinalizers() {
  const runtime = new Runtime({ database: ":memory:" });
  const finalizing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nativeSeen: string[] = [];
  const legacySeen: string[] = [];
  const native = storeProbe("revoked-listeners", (lake) => {
    lake.event(hook);
    lake.event(announced);
    lake.onEmit(hook, (value) => {
      nativeSeen.push(value);
    });
    lake.onCommit(() =>
      Effect.sync(() => {
        nativeSeen.push("commit");
      }),
    );
    lake.on(announced, (value) =>
      Effect.sync(() => {
        nativeSeen.push(value);
      }),
    );
    return Effect.addFinalizer(() =>
      Effect.sync(() => {
        finalizing.resolve();
      }).pipe(Effect.andThen(Effect.tryPromise((_signal) => release.promise).pipe(Effect.orDie))),
    );
  });
  try {
    await runtime.start([
      native.selected,
      {
        name: "legacy-stop-probe",
        requires: [native.selected.name],
        activate(ctx) {
          ctx.on(hook, (value) => {
            legacySeen.push(value);
          });
          ctx.on(announced, (value) => {
            legacySeen.push(value);
          });
          ctx.resource({
            start() {},
            stop() {},
            quiesce() {
              ctx.graph.atomic(() => {
                ctx.emit(hook, "transactional at revoke");
                ctx.graph.add({ title: "revoking" });
                ctx.emit(announced, "committed at revoke");
              });
            },
          });
        },
      },
    ]);
    const stopped = runtime.stop();
    await finalizing.promise;
    await runtime.drain();
    expect(nativeSeen).toEqual([]);
    expect(legacySeen).toEqual(["transactional at revoke", "committed at revoke"]);
    release.resolve();
    await stopped;
  } finally {
    release.resolve();
    await runtime.stop();
  }
}

export async function typedEventSnapshots() {
  const runtime = new Runtime({ database: ":memory:" });
  const when = Schema.DateTimeUtcFromString;
  const at = DateTime.makeUnsafe("2026-12-11T12:00:00.000Z");
  const transaction = defineEvent({ name: "date.hook", phase: "transactional", schema: when });
  const committed = defineEvent({ name: "date.committed", phase: "afterCommit", schema: when });
  const seen: DateTime.Utc[] = [];
  const native = storeProbe("date-probe", (lake) => {
    lake.event(transaction);
    lake.event(committed);
    lake.onEmit(transaction, (value) => {
      seen.push(value);
    });
    lake.on(committed, (value) =>
      Effect.sync(() => {
        seen.push(value);
      }),
    );
  });
  try {
    await runtime.start([native.selected]);
    const lake = await native.handle;
    const stream = await runtime.invoke("events", { command: "stream", events: [committed.name] });
    if (!isStream(stream)) throw new Error("Expected an event stream");
    const iterator = stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({
      value: { type: "ready", events: [committed.name] },
    });
    await Effect.runPromise(
      lake.write((tx) => {
        tx.emit(transaction, at);
        tx.emit(committed, at);
      }),
    );
    expect(await iterator.next()).toMatchObject({
      value: { type: "event", event: committed.name, data: "2026-12-11T12:00:00.000Z" },
    });
    await runtime.drain();
    await iterator.return?.();
    expect(seen.map((value) => Schema.is(when)(value))).toEqual([true, true]);
    expect(seen.map((value) => DateTime.formatIso(value))).toEqual([
      "2026-12-11T12:00:00.000Z",
      "2026-12-11T12:00:00.000Z",
    ]);
  } finally {
    await runtime.stop();
  }
}

function storeProbe(
  name: string,
  activate: (lake: Lake) => void | Effect.Effect<void, Fault, Scope.Scope>,
) {
  const handle = Promise.withResolvers<Lake>();
  const extension = defineExtension({
    name,
    activate(lake) {
      handle.resolve(lake);
      return activate(lake);
    },
  });
  return { handle: handle.promise, selected: extension() };
}

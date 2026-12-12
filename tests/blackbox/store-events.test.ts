import { expect, test } from "bun:test";

import { defineEvent, defineOp, Runtime } from "@botlake/core";
import { z } from "zod";

import {
  guardsAndJoin,
  orderedDelivery,
  hiddenResults,
  nonBlockingRead,
  caughtHookRefusal,
  hookAuthority,
  sqlCannotControlTransaction,
  sqlRollbackFencesTheRestOfTheWrite,
  revokeBeforeFinalizers,
  typedEventSnapshots,
} from "../../packages/core/test/fixtures/store-events.ts";

test(
  "guards refuse other writers; join borrows the provider's authority in the same commit",
  guardsAndJoin,
);

test(
  "native and legacy handles share transactions, ordered delivery, reports and release",
  orderedDelivery,
);

test(
  "hidden deferred results roll back SQL and graph changes and cannot write through an escaped view",
  hiddenResults,
);

test(
  "read-only graph and named-query lookups work while another SQLite connection holds a write lock",
  nonBlockingRead,
);

test(
  "catching a deferred hook refusal does not salvage any writes or notifications",
  caughtHookRefusal,
);
test("transactional hooks write as the subscriber, not as the emitter", hookAuthority);
test(
  "callback SQL cannot commit, roll back or create savepoints outside Graph's transaction control",
  sqlCannotControlTransaction,
);
test(
  "an implicit SQLite rollback fences later Graph and SQL writes in the callback",
  sqlRollbackFencesTheRestOfTheWrite,
);
test(
  "native observers and hooks are revoked before legacy revokers and owner finalizers",
  revokeBeforeFinalizers,
);
test(
  "native listeners get decoded schema values while the wire gets encoded JSON",
  typedEventSnapshots,
);

test("ordered legacy after-commit observers retain each emitting call's environment", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const observed: Array<[string, string | undefined]> = [];
  const event = defineEvent({ name: "probe.actor", phase: "afterCommit", schema: z.string() });
  try {
    await runtime.start([
      {
        name: "legacy-observers",
        activate(ctx) {
          ctx.registerEvent(event);
          ctx.on(event, async (name) => {
            observed.push([name, ctx.env.bl["BL_ACTOR"]]);
            if (name === "first") {
              entered.resolve();
              await release.promise;
              observed.push(["first resumed", ctx.env.bl["BL_ACTOR"]]);
            }
          });
          ctx.register(
            defineOp({
              name: "actor-event",
              input: z.string(),
              output: z.null(),
              handler: (name) => {
                ctx.emit(event, name);
                return null;
              },
            }),
          );
        },
      },
    ]);
    await runtime.invoke("actor-event", "first", { env: { BL_ACTOR: "actor-a" } });
    await entered.promise;
    await runtime.invoke("actor-event", "second", { env: { BL_ACTOR: "actor-b" } });
    runtime.context.emit(event, "outside a call");
    release.resolve();
    await runtime.drain();
    expect(observed).toEqual([
      ["first", "actor-a"],
      ["first resumed", "actor-a"],
      ["second", "actor-b"],
      ["outside a call", undefined],
    ]);
  } finally {
    release.resolve();
    await runtime.stop();
  }
}, 5000);

test("a committed checkpoint is observed before the caller's next Promise continuation", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const order: string[] = [];
  try {
    await runtime.start([
      {
        name: "checkpoint",
        activate(ctx) {
          ctx.subscribe(({ changes }) => {
            for (const change of changes) {
              if (change.kind !== "node" || change.before !== null || change.after === null)
                continue;
              const phase = ctx.graph.show(change.after.id).attributes["fixture/phase"];
              order.push(`observe ${z.string().parse(phase)}`);
            }
          });
          ctx.register(
            defineOp({
              name: "checkpoint",
              input: z.null(),
              output: z.null(),
              async handler() {
                const node = ctx.graph.add({
                  title: "Checkpoint",
                  attributes: { "fixture/phase": "pending" },
                });
                order.push("commit returned");
                await Promise.resolve();
                ctx.graph.setAttributes(node.id, { "fixture/phase": "published" });
                order.push("publish returned");
                return null;
              },
            }),
          );
        },
      },
    ]);
    await runtime.drain();
    await runtime.invoke("checkpoint", null);
    await runtime.drain();
    expect(order).toEqual(["commit returned", "observe pending", "publish returned"]);
  } finally {
    await runtime.stop();
  }
});

/**
 * Startup repair of mail attribution on a disposable linked lake. Damages the derived links while
 * the lake is stopped, restarts and compares the whole graph. Timings are reported, never asserted.
 *
 * `bun scripts/mail-graph/startup.ts`; set MESSAGES to scale the mailbox for a benchmark.
 */
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { join } from "node:path";

import { z } from "zod";

import { system } from "../../tests/blackbox/fixtures/system.ts";
import { call, mailLake } from "./fixture.ts";

const size = z.coerce.number().int().min(4).default(40).parse(process.env["MESSAGES"]);
const startup = z.object({ identity: z.string(), nodeId: z.string() });
const sent = z.object({ id: z.string(), from: z.string(), to: z.string() });
const rows = z.array(
  z.object({ rowid: z.number(), from_id: z.string(), to_id: z.string(), relation: z.string() }),
);
const fixture = await system();
try {
  const workspace = await mailLake(fixture, "mail-startup");
  const register = async (nativeSessionId: string) =>
    startup.parse(
      await call(fixture, workspace, "seed", "identity", {
        command: "startup",
        provider: "codex",
        nativeSessionId,
      }),
    );
  const alice = await register("alice");
  const bob = await register("bob");
  const send = async (from: string, to: string) =>
    sent.parse(
      await call(fixture, workspace, from, "mail", {
        command: "send",
        to,
        subject: "Startup",
        body: "body",
      }),
    );
  const missing = await send(alice.identity, bob.identity);
  const wrong = await send(bob.identity, alice.identity);
  const toUnknown = await send(alice.identity, "nobody");
  const fromUnknown = await send("ghost", alice.identity);
  const messages = [missing, wrong, toUnknown, fromUnknown];
  const addresses = [alice.identity, bob.identity, "nobody", "ghost"];
  for (let i = messages.length; i < size; i++)
    messages.push(
      await send(addresses[i % 4] ?? alice.identity, addresses[(i + 1) % 3] ?? bob.identity),
    );

  const registered = new Map([
    [alice.identity, alice.nodeId],
    [bob.identity, bob.nodeId],
  ]);
  const database = join(workspace, ".botlake/world.db");
  const links = () => {
    const db = new Database(database, { readonly: true });
    const found = rows.parse(
      db
        .query(
          "SELECT rowid, from_id, to_id, relation FROM edges WHERE relation LIKE 'mail/sent-%' ORDER BY from_id, relation, to_id",
        )
        .all(),
    );
    db.close();
    return found;
  };
  const graph = () => links().map((edge) => `${edge.from_id} ${edge.relation} ${edge.to_id}`);
  const expected = (extra: string[] = []) =>
    [
      ...messages.flatMap((message) =>
        (
          [
            [message.from, "mail/sent-by"],
            [message.to, "mail/sent-to"],
          ] as const
        ).flatMap(([name, relation]) => {
          const node = registered.get(name);
          return node === undefined ? [] : [`${message.id} ${relation} ${node}`];
        }),
      ),
      ...extra,
    ].toSorted();
  const stop = () => fixture.botlake(["lake", "stop", "--workspace", workspace]);
  const start = async () => {
    const started = performance.now();
    await fixture.botlake(["lake", "start", "--workspace", workspace]);
    return Math.round(performance.now() - started);
  };
  // Stopping drains live linking before the graph is read.
  await stop();
  assert.deepEqual(graph().toSorted(), expected(), "live linking");
  const db = new Database(database);
  const insert = db.query(
    "INSERT INTO edges (from_id, to_id, relation, attributes) VALUES (?, ?, ?, '{}')",
  );
  // Two names that also match `bob`: a later duplicate, and an earlier node whose name is archived.
  for (const [id, createdAt, archived] of [
    ["901-later-twin", "9999-01-01T00:00:00.000Z", 0],
    ["902-archived-name", "2000-01-01T00:00:00.000Z", 1],
  ] as const) {
    db.query("INSERT INTO nodes VALUES (?, 'decoy', 'active', ?, ?, 1)").run(
      id,
      createdAt,
      createdAt,
    );
    db.query("INSERT INTO attributes VALUES (?, 'identity/id', ?, ?)").run(
      id,
      JSON.stringify(bob.identity),
      archived,
    );
    insert.run(wrong.id, id, "mail/sent-by");
  }
  db.query("DELETE FROM edges WHERE from_id = ? AND relation LIKE 'mail/sent-%'").run(missing.id);
  db.query("DELETE FROM edges WHERE from_id = ? AND to_id = ?").run(wrong.id, bob.nodeId);
  insert.run(wrong.id, alice.nodeId, "mail/sent-by");
  insert.run(toUnknown.id, bob.nodeId, "mail/sent-to");
  insert.run(fromUnknown.id, alice.nodeId, "mail/sent-by");
  // An edge into a message is not attribution of that message, so repair leaves it alone.
  insert.run(bob.nodeId, missing.id, "mail/sent-to");
  db.close();
  const incoming = `${bob.nodeId} mail/sent-to ${missing.id}`;

  const repairMs = await start();
  assert.deepEqual(graph().toSorted(), expected([incoming]), "restart repair");

  const repaired = links();
  await stop();
  const cleanMs = await start();
  assert.deepEqual(links(), repaired, "a correct graph is not rewritten");

  messages.push(await send(alice.identity, "pi-late"));
  const lateNode = z
    .object({ id: z.string() })
    .parse(
      await call(fixture, workspace, "seed", "node", { command: "add", title: "Late identity" }),
    );
  await stop();
  // Registration that live handling never saw, so only startup can link it.
  const offline = new Database(database);
  offline
    .query("INSERT INTO attributes VALUES (?, 'identity/id', ?, 0)")
    .run(lateNode.id, JSON.stringify("pi-late"));
  offline.close();
  registered.set("pi-late", lateNode.id);
  await start();
  assert.deepEqual(graph().toSorted(), expected([incoming]), "late registration");

  console.log(JSON.stringify({ passed: true, messages: messages.length, repairMs, cleanMs }));
} finally {
  await fixture.close();
}

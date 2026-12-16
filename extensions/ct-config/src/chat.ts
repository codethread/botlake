import { defineExtension, Fault, noteAttributes, noteRelations, q, type Node } from "@botlake/core";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const countKey = "chat/count";
const authorKey = "chat/author";
const seqKey = "chat/seq";
const rooms = q.exists(q.attr(countKey));
const sequence = q.attr(seqKey);
const roomInput = Schema.Struct({ id: Schema.NonEmptyString });
const messageText = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(4000));
const pageSize = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed(20)))
  .annotate({ description: "Page size (default 20; range 1–100)" });
const fromStart = Schema.Natural.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));
const seqNumber = Schema.Int.check(Schema.isGreaterThan(0));
const roomOutput = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.String,
  closed: Schema.Boolean,
  count: Schema.Natural,
  updatedAt: Schema.String,
});
const messageOutput = Schema.Struct({
  seq: seqNumber,
  author: Schema.NonEmptyString,
  text: Schema.String,
  at: Schema.String,
});
const isRoom = Schema.is(roomOutput);
const isMessage = Schema.is(messageOutput);

const createChat = defineExtension({
  name: "chat",
  source: import.meta.url,
  activate(lake) {
    lake.guard((change, { graph }) => {
      if (change.kind === "node") {
        if (isChatNode(change.before) || isChatNode(change.after))
          throw new Fault("chat", "Room and message changes require bl chat");
      } else {
        const edge = change.after ?? change.before;
        if (
          edge?.relation === noteRelations.notes &&
          graph.count({ where: q.and(q.eq("id", edge.from_id), q.exists(sequence)) }) > 0
        )
          throw new Fault("chat", "Chat message links cannot be changed");
      }
    });
    lake.query("chat-updated", {
      description: "Chat has new messages or is closed",
      params: ["id", "after"],
      where: q.and(
        rooms,
        q.eq("id", q.param("id")),
        q.or(q.eq("state", "closed"), q.gt(q.attr(countKey), q.param("after"))),
      ),
    });
    lake.commands({
      name: "chat",
      description: "Short shared conversations",
      primer: [
        "Read with --after set to nextAfter until null. After posting, read from your last seen seq, not the receipt.",
        "Wait only once caught up: use the last read room.count as N.",
        'With Batteries: bl await --query chat-updated --params \'{"id":"ROOM","after":N}\' --min-count 1 --timeout-secs SECS.',
        "reason=satisfied means a new post or closure, so read again; room.closed ends the conversation. reason=timeout means the wait ended without seeing an update; read again to check the room. Chat records posts, not who is waiting, so nobody can tell you stopped unless you post. Chat sets no wait length or stopping rule; take SECS and what to do on timeout from your brief or the rules for that conversation.",
      ].join(" "),
      commands: {
        open: {
          description: "Open a room; returns its summary",
          input: Schema.Struct({
            title: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
          }),
          args: ["title"],
          output: roomOutput,
          handler: ({ title }) =>
            lake.write(({ graph }) => summary(graph.add({ title, attributes: { [countKey]: 0 } }))),
        },
        list: {
          description: "List room summaries in creation order; continue at nextOffset until null",
          input: Schema.Struct({
            offset: fromStart.annotate({ description: "Offset from nextOffset (default 0)" }),
            limit: pageSize,
          }),
          output: Schema.Struct({
            rooms: Schema.Array(roomOutput),
            total: Schema.Natural,
            nextOffset: Schema.NullOr(Schema.Natural),
          }),
          handler: ({ offset, limit }) =>
            lake.read(({ graph }) => {
              const page = graph.list({ where: rooms, offset, limit }).map((node) => summary(node));
              const total = graph.count({ where: rooms });
              const end = offset + page.length;
              return { rooms: page, total, nextOffset: end < total ? end : null };
            }),
        },
        read: {
          description: "Read messages in posting order; continue at nextAfter until null",
          input: Schema.Struct({
            id: roomInput.fields.id,
            after: fromStart.annotate({ description: "Read after this message seq (default 0)" }),
            limit: pageSize,
          }),
          args: ["id"],
          output: Schema.Struct({
            room: roomOutput,
            messages: Schema.Array(messageOutput),
            nextAfter: Schema.NullOr(seqNumber),
          }),
          handler: ({ id, after, limit }) =>
            lake.read(({ graph }) => {
              const room = summary(graph.show(id));
              if (after >= room.count) return { room, messages: [], nextAfter: null };
              const end = Math.min(after + limit, room.count);
              const messages = graph
                .list({
                  where: q.and(
                    q.edgeOut(noteRelations.notes, q.eq("id", id)),
                    q.gt(sequence, after),
                    q.lte(sequence, end),
                  ),
                  limit,
                })
                .map((node) => message(node))
                .toSorted((a, b) => a.seq - b.seq);
              if (
                messages.length !== end - after ||
                messages.some((m, i) => m.seq !== after + i + 1)
              )
                throw new Fault("chat", `Room ${id} has an inconsistent transcript after ${after}`);
              return { room, messages, nextAfter: end < room.count ? end : null };
            }),
        },
        say: {
          description: "Post as the calling identity; returns the room id and message seq",
          input: Schema.Struct({ id: roomInput.fields.id, text: messageText }),
          args: ["id", "text"],
          output: Schema.Struct({ id: Schema.NonEmptyString, seq: seqNumber }),
          handler: ({ id, text }, call) =>
            lake.write(({ graph, now }) => {
              if (call.identity === null) throw new Fault("identity", "Chat requires --identity");
              const room = summary(graph.show(id));
              if (room.closed) throw new Fault("chat", "This chat is closed");
              const seq = room.count + 1;
              const posted = graph.add({
                title: "Note",
                state: "closed",
                attributes: {
                  [authorKey]: call.identity,
                  [seqKey]: seq,
                  [noteAttributes.text]: text,
                  [noteAttributes.at]: DateTime.formatIso(DateTime.makeUnsafe(now)),
                },
              });
              graph.connect(posted.id, id, noteRelations.notes);
              graph.update(id, { attributes: { [countKey]: seq } });
              return { id, seq };
            }),
        },
        close: {
          description: "Close a room to posts and return its summary",
          input: roomInput,
          args: ["id"],
          output: roomOutput,
          handler: ({ id }) =>
            lake.write(({ graph }) => {
              const room = summary(graph.show(id));
              return room.closed ? room : summary(graph.update(id, { state: "closed" }));
            }),
        },
      },
    });
  },
});
export const chat = createChat();

function isChatNode(node: Node | null): boolean {
  return (
    node !== null &&
    [countKey, seqKey, authorKey].some((key) => Object.hasOwn(node.attributes, key))
  );
}

function summary(node: Node) {
  const room = {
    id: node.id,
    title: node.title,
    closed: node.state === "closed",
    count: node.attributes[countKey],
    updatedAt: node.updated_at,
  };
  if (room.count === undefined) throw new Fault("chat", `Node ${node.id} is not a chat room`);
  if (!isRoom(room) || node.state === "replaced")
    throw new Fault("chat", `Invalid chat room ${node.id}`);
  return room;
}

function message(node: Node) {
  const entry = {
    seq: node.attributes[seqKey],
    author: node.attributes[authorKey],
    text: node.attributes[noteAttributes.text],
    at: node.created_at,
  };
  if (!isMessage(entry)) throw new Fault("chat", `Invalid chat message ${node.id}`);
  return entry;
}

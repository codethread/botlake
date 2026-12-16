import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { system, type System } from "./fixtures/system.ts";

const identified = z.object({ id: z.string() });
const receipt = z.strictObject({ id: z.string(), seq: z.number().int().positive() });
const roomPage = z.strictObject({
  rooms: z.array(identified),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const readPage = z.strictObject({
  room: identified.extend({ closed: z.boolean(), count: z.number() }),
  messages: z.array(z.object({ seq: z.number(), author: z.string(), text: z.string() })),
  nextAfter: z.number().nullable(),
});
const inspection = z.object({
  invocations: z.object({ sample: z.array(z.object({ quiet: z.boolean(), ageMs: z.number() })) }),
});

async function waitUntilBlocked(host: System) {
  const deadline = performance.now() + 3000;
  do {
    const { invocations } = inspection.parse(await host.botlake(["inspect"]));
    if (invocations.sample.some((sample) => sample.quiet && sample.ageMs >= 200)) return;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("Chat await did not enter a blocked wait");
}

test("chat pages ordered posts, protects the transcript, and wakes a blocked reader", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("chat", []);
    await Bun.write(
      join(workspace, ".botlake/lake.ts"),
      `import { createLake } from "@botlake/core";
import batteries from "@botlake/extension-batteries";
import { chat } from "@botlake/extension-ct-config";
export const lake = createLake({ name: "chat", extensions: [batteries, chat] });`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const cli = (...args: string[]) => host.cli(["--workspace", workspace, ...args]);
    const failure = async (op: string, input: object) => {
      const error = await host.cli(
        [
          "--json",
          "--workspace",
          workspace,
          "--identity",
          "late",
          "--input",
          JSON.stringify(input),
          op,
        ],
        false,
      );
      return z
        .object({ code: z.string(), message: z.string() })
        .parse(JSON.parse(z.string().parse(error)));
    };
    expect(await cli("help", "chat", "read")).toMatchObject([
      {
        cli: {
          flags: {
            after: { type: "number" },
            limit: { description: "Page size (default 20; range 1–100)" },
          },
        },
      },
    ]);
    expect(await cli("help", "chat", "list")).toMatchObject([
      {
        cli: {
          flags: {
            offset: { type: "number" },
            limit: { description: "Page size (default 20; range 1–100)" },
          },
        },
      },
    ]);
    const [primer] = z.tuple([z.object({ primer: z.string() })]).parse(await cli("prime", "chat"));
    expect(primer.primer).toContain("not the receipt");
    const open = async (title: string) => identified.parse(await cli("chat", "open", title)).id;
    const id = await open("Briefing");
    const ids = [id];
    for (let i = 1; i <= 20; i++) ids.push(await open(`Room ${i}`));
    const say = async (author: string, text = author) =>
      receipt.parse(await cli("--identity", author, "chat", "say", id, text));
    const read = async (...flags: string[]) =>
      readPage.parse(await cli("chat", "read", id, ...flags));
    const wait = (after: number, seconds: number) =>
      cli(
        "await",
        "--query",
        "chat-updated",
        "--params",
        JSON.stringify({ id, after }),
        "--min-count",
        "1",
        "--timeout-secs",
        String(seconds),
      );

    const wakesOn = async (after: number, change: () => Promise<void>) => {
      const [result] = await Promise.all([wait(after, 5), waitUntilBlocked(host).then(change)]);
      expect(result).toMatchObject({ reason: "satisfied", count: 1 });
    };

    expect(await wait(0, 1)).toMatchObject({ reason: "timeout", count: 0 });
    await wakesOn(0, async () => {
      expect(await say("first", "a".repeat(4000))).toEqual({ id, seq: 1 });
    });
    expect(
      await failure("node", { command: "update", id, attributes: { "chat/count": 0 } }),
    ).toMatchObject({ code: "chat" });
    expect(await failure("node", { command: "update", id, state: "closed" })).toMatchObject({
      code: "chat",
    });
    expect(
      await failure("node", {
        command: "add",
        title: "Note",
        state: "closed",
        attributes: { "note/text": "forged", "chat/seq": 2, "chat/author": "first" },
      }),
    ).toMatchObject({ code: "chat" });

    for (let i = 2; i <= 20; i += 2) {
      const posted = await Promise.all([say(`person-${i}`), say(`person-${i + 1}`)]);
      expect(posted.map((post) => post.seq).toSorted((a, b) => a - b)).toEqual([i, i + 1]);
      expect(posted.map((post) => post.id)).toEqual([id, id]);
    }
    const first = await read();
    expect(first.room).toMatchObject({ id, count: 21, closed: false });
    expect(first.messages.map((m) => m.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(first.messages[0]).toEqual({ seq: 1, author: "first", text: "a".repeat(4000) });
    expect(first.nextAfter).toBe(20);
    const rest = await read("--after", "20", "--limit", "100");
    expect(rest.messages).toMatchObject([{ seq: 21 }]);
    expect(rest.nextAfter).toBeNull();
    const others = first.messages.slice(1).concat(rest.messages);
    expect(others.map((m) => m.author).toSorted()).toEqual(
      Array.from({ length: 20 }, (_, i) => `person-${i + 2}`).toSorted(),
    );
    for (const m of others) expect(m.text).toBe(m.author);
    expect(await read("--after", "21")).toMatchObject({ messages: [], nextAfter: null });
    expect(await failure("chat", { command: "read", id, limit: 101 })).toMatchObject({
      code: "validation",
    });
    expect(await failure("chat", { command: "list", limit: 101 })).toMatchObject({
      code: "validation",
    });

    const list = roomPage.parse(await cli("chat", "list"));
    expect(list.rooms.map((room) => room.id)).toEqual(ids.slice(0, 20));
    expect(list).toMatchObject({ total: 21, nextOffset: 20 });
    const last = roomPage.parse(await cli("chat", "list", "--offset", "20", "--limit", "100"));
    expect(last.rooms.map((room) => room.id)).toEqual(ids.slice(20));
    expect(last).toMatchObject({ total: 21, nextOffset: null });

    const { nodes } = z
      .object({
        nodes: z.array(identified.extend({ attributes: z.record(z.string(), z.unknown()) })),
      })
      .parse(await cli("node", "list", "--lean=false"));
    const note = identified.parse(nodes.find((node) => node.attributes["chat/seq"] === 1));
    expect(
      await failure("node", {
        command: "update",
        id: note.id,
        attributes: { "chat/author": "other" },
      }),
    ).toMatchObject({ code: "chat" });
    expect(
      await failure("edge", { command: "remove", from: note.id, to: id, relation: "notes" }),
    ).toMatchObject({ code: "chat" });
    expect(await failure("node", { command: "burn", ids: [note.id] })).toMatchObject({
      code: "chat",
    });

    await wakesOn(21, async () => {
      expect(await cli("chat", "close", id)).toMatchObject({ id, closed: true, count: 21 });
    });
    const late = await failure("chat", { command: "say", id, text: "late" });
    expect(late.code).toBe("chat");
    expect(late.message).toContain("closed");
    expect(await read("--limit", "100")).toMatchObject({
      room: { closed: true, count: 21 },
      messages: [...first.messages, ...rest.messages],
      nextAfter: null,
    });
  } finally {
    await host.close();
  }
}, 60000);

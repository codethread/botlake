import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { referenceBoard } from "./fixtures/references.ts";
import { system } from "./fixtures/system.ts";

const identified = z.object({ id: z.string() });
const iceboxed = z.strictObject({ id: z.string(), iced: z.boolean(), changed: z.number() });
const row = z.looseObject({ id: z.string(), iced: z.boolean().optional() });
const listed = z.object({ items: z.array(row), total: z.number() });
const topology = z.object({
  nodes: z.array(row),
  edges: z.array(z.object({ from: z.string(), to: z.string() })),
  context: z.array(z.string()),
  omittedLinks: z.number(),
});
const shown = z.object({
  item: z.looseObject({
    iced: z.boolean().optional(),
    revision: z.number(),
    state: z.string(),
    assignee: z.string().nullable().optional(),
    closedAt: z.string().nullable(),
  }),
  ready: z.boolean(),
  prerequisites: z.array(row),
  references: z.array(row),
  history: z.unknown(),
});
type Shown = z.infer<typeof shown>;
const stored = z.object({ attributes: z.record(z.string(), z.unknown()) });

test("Work icebox hides a group and its current members without touching anything else", async () => {
  const host = await system();
  try {
    const owner = await referenceBoard(host, "icebox-owner");
    const board = await referenceBoard(host, "icebox");
    await Bun.write(
      join(board, "work.ts"),
      `import { defineProbe, work } from "@botlake/extension-work";
import { z } from "zod";
import references from "./references.ts";
export default work({ references, probes: [defineProbe({
  name: "held", description: "Never answers", params: z.object({}),
  policy: { everyMs: 3600000, maxAttempts: 2, timeoutMs: 3600000 },
  async run(_params, { signal }) {
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { outcome: "failed", message: "withdrawn" };
  },
})] });
`,
    );
    for (const workspace of [owner, board])
      await host.botlake(["lake", "start", "--workspace", workspace]);

    const bl = (...args: string[]) => host.cli(["--workspace", board, ...args]);
    const refused = async (id: string) =>
      JSON.parse(
        z
          .string()
          .parse(await host.cli(["--json", "--workspace", board, "work", "icebox", id], false)),
      ) as unknown;
    const create = async (title: string, ...flags: string[]) =>
      identified.parse(await bl("work", "create", title, ...flags)).id;
    const task = (title: string, ...flags: string[]) =>
      create(title, "--purpose", "implementation", ...flags);
    const group = (title: string, ...flags: string[]) => create(title, "--kind", "group", ...flags);
    const icebox = async (id: string, ...flags: string[]) =>
      iceboxed.parse(await bl("work", "icebox", id, ...flags));
    const list = async (...flags: string[]) =>
      listed.parse(await bl("work", "list", "--limit", "100", ...flags));
    const ids = (rows: { id: string }[]) => rows.map(({ id }) => id).toSorted();
    const view = async (command: "tree" | "graph", ...args: string[]) =>
      topology.parse(await bl("work", command, ...args));
    const show = async (id: string) =>
      shown.parse(await bl("work", "show", id, "--show-history", "--show-context"));
    const marker = async (id: string) =>
      stored.parse(await bl("node", "show", id)).attributes["work/iced"];
    const text = async (...args: string[]) => {
      const child = Bun.spawn(
        [host.blBin, "--workspace", board, "work", ...args, "--format", "text"],
        { env: host.env, stdout: "pipe" },
      );
      return new Response(child.stdout).text();
    };

    const outer = await group("Outer context");
    const inner = await group("Inner context", "--parent", outer);
    const done = await group("Finished context", "--parent", inner);
    const blocker = await task("Outside blocker");
    const related = await task("Outside reference");
    const first = await task("Needle first", "--parent", outer, "--prerequisite", blocker);
    const claimed = await task("Needle claimed", "--parent", inner);
    const closed = await task("Needle closed", "--parent", inner);
    const finished = await task("Needle finished", "--parent", done);
    for (const id of [closed, finished, done]) await bl("work", "close", id);
    const dependent = await task("Outside dependent", "--prerequisite", first);
    const review = await create("Outside review", "--purpose", "review", "--subject", first);
    await bl("work", "link", first, related, "--relation", "references");
    await bl("work", "claim", claimed);
    const gate = identified.parse(
      await bl(
        "gate",
        "create",
        "Member gate",
        "--probe",
        "held",
        "--parent",
        inner,
        "--dependent",
        first,
      ),
    ).id;
    const published = identified.parse(
      await host.bl(owner, "work", {
        command: "create",
        purpose: "implementation",
        title: "Published elsewhere",
      }),
    ).id;
    const remote = z
      .object({ to: z.string() })
      .parse(
        await bl(
          "work",
          "link",
          claimed,
          published,
          "--to-workspace",
          owner,
          "--relation",
          "depends-on",
        ),
      ).to;

    const members = [outer, inner, done, first, claimed, closed, finished];
    const outside = [blocker, related, dependent, review];
    const before = await Promise.all(members.map((id) => show(id)));
    const before_gate = await show(gate);
    const before_graph = await view("graph", "--state", "all");
    const before_tree = await view("tree", "--state", "all");

    expect(await icebox(outer)).toEqual({ id: outer, iced: true, changed: members.length });

    // Only the marker changes: lifecycle, assignment, readiness, links and history survive.
    const after = await Promise.all(members.map((id) => show(id)));
    const facts = ({ item, ready, prerequisites, references, history }: Shown) => ({
      state: item.state,
      assignee: item.assignee,
      closedAt: item.closedAt,
      ready,
      prerequisites: ids(prerequisites),
      references: ids(references),
      history,
    });
    expect(after.map((entry) => facts(entry))).toEqual(before.map((entry) => facts(entry)));
    expect(after.map(({ item }) => item.iced)).toEqual(members.map(() => true));
    for (const id of members) expect(await marker(id)).toBe(true);
    for (const id of [...outside, gate, remote]) expect(await marker(id)).toBeUndefined();
    expect((await show(gate)).item).toEqual(before_gate.item);
    expect(
      stored.parse(await host.bl(owner, "node", { command: "show", id: published })).attributes[
        "work/iced"
      ],
    ).toBeUndefined();
    expect(await icebox(outer)).toEqual({ id: outer, iced: true, changed: 0 });
    expect(
      (await Promise.all(members.map((id) => show(id)))).map(({ item }) => item.revision),
    ).toEqual(after.map(({ item }) => item.revision));
    expect(await bl("work", "dependencies", first)).toMatchObject({ node: { iced: true } });
    expect(await bl("work", "dependencies", gate)).not.toHaveProperty("node.iced");

    // Default listings, queues, search and paging totals leave iced work out.
    const visible = [...outside, gate, remote].toSorted();
    expect(ids((await list()).items)).toEqual(visible);
    expect((await list("--state", "all")).total).toBe(visible.length);
    expect((await list("--include-iced", "--state", "all")).total).toBe(
      visible.length + members.length,
    );
    const paged = listed.parse(await bl("work", "list", "--limit", "1"));
    expect(paged.total).toBe(visible.length);
    expect((await list("--search", "Needle")).total).toBe(0);
    const found = await list("--search", "Needle", "--include-iced");
    expect(ids(found.items)).toEqual([first, claimed, closed, finished].toSorted());
    expect(found.items.every((item) => item.iced === true)).toBe(true);
    for (const [queue, hidden] of [
      ["assigned", claimed],
      ["waiting", first],
      ["ready", inner],
    ] as const) {
      expect(ids((await list("--view", queue)).items)).not.toContain(hidden);
      expect(ids((await list("--view", queue, "--include-iced")).items)).toContain(hidden);
    }

    // Topology hides iced nodes but keeps explicit roots, labelled ancestors and omitted links.
    const tree = await view("tree");
    expect(ids(tree.nodes)).toEqual([...outside, gate, outer, inner].toSorted());
    expect(tree.context.toSorted()).toEqual([outer, inner].toSorted());
    expect(tree.nodes.find((node) => node.id === inner)?.iced).toBe(true);
    expect(ids((await view("tree", first, "--lean")).nodes)).toEqual([first]);
    const graph = await view("graph", dependent);
    // The hidden node still carries scope to its visible prerequisites; its links are counted.
    expect(ids(graph.nodes)).toEqual([dependent, blocker, gate].toSorted());
    expect(graph.omittedLinks).toBe(3);
    expect(ids((await view("graph", dependent, "--include-iced")).nodes)).toContain(first);
    const revealed = await view("graph", "--state", "all", "--include-iced");
    expect(revealed.edges).toEqual(before_graph.edges);
    expect((await view("tree", "--state", "all", "--include-iced")).edges).toEqual(
      before_tree.edges,
    );
    const lean = await view("tree", "--state", "all", "--include-iced", "--lean");
    expect(lean.nodes.find((node) => node.id === closed)).toEqual({
      id: closed,
      title: "Needle closed",
      state: "closed",
      iced: true,
    });
    expect(lean.nodes.find((node) => node.id === gate)).toEqual({
      id: gate,
      title: "Member gate",
      state: "open",
    });
    expect(await text("tree", "--lean")).toContain("Inner context [open, iced, context]");
    expect(await text("tree", outer, "--include-iced")).toContain("open · iced · ");
    expect(await text("graph", dependent)).toContain(
      "3 links omitted by the state or iced filter.",
    );

    // Relationship summaries, review subjects and reviews still report the value.
    expect(await bl("work", "show", dependent)).toMatchObject({
      ready: false,
      prerequisites: [{ id: first, iced: true }],
    });
    expect(await bl("work", "show", review)).toMatchObject({
      item: { iced: false },
      subject: { id: first, iced: true },
    });
    expect(await bl("work", "show", first)).toMatchObject({
      reviews: [{ id: review, iced: false }],
    });

    // Gates, imported observations and foreign records are refused.
    expect(await refused(gate)).toMatchObject({ code: "work-gate" });
    expect(await refused(remote)).toMatchObject({ code: "reference-read-only" });
    expect(await marker(gate)).toBeUndefined();
    expect(await marker(remote)).toBeUndefined();

    // A member thaws alone, and new or moved work keeps its own value.
    expect(await icebox(claimed, "--thaw")).toEqual({ id: claimed, iced: false, changed: 1 });
    expect(await marker(claimed)).toBeUndefined();
    expect(await marker(inner)).toBe(true);
    expect(ids((await list("--view", "assigned")).items)).toEqual([claimed]);
    const late = await task("Added later", "--parent", inner);
    await bl("work", "move", first, "--root");
    expect(await marker(late)).toBeUndefined();
    expect(await marker(first)).toBe(true);
    await bl("work", "move", first, "--parent", outer);

    // Repeating the request reapplies it to current membership, then thaw deletes every marker.
    expect(await icebox(outer)).toEqual({ id: outer, iced: true, changed: 2 });
    expect(await icebox(outer, "--thaw")).toEqual({
      id: outer,
      iced: false,
      changed: members.length + 1,
    });
    expect(await icebox(outer, "--thaw")).toEqual({ id: outer, iced: false, changed: 0 });
    // A group thaw also clears a member that was iced on its own.
    expect(await icebox(claimed)).toEqual({ id: claimed, iced: true, changed: 1 });
    expect(await icebox(outer, "--thaw")).toEqual({ id: outer, iced: false, changed: 1 });
    for (const id of [...members, late]) expect(await marker(id)).toBeUndefined();
    expect((await list("--state", "all")).total).toBe(visible.length + members.length + 1);

    // A single task changes only itself.
    expect(await icebox(blocker)).toEqual({ id: blocker, iced: true, changed: 1 });
    expect((await show(first)).ready).toBe(false);
    await bl("work", "close", blocker);
    expect(await marker(blocker)).toBe(true);
  } finally {
    await host.close();
  }
}, 120000);

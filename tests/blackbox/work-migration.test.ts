import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Graph, Runtime } from "@botlake/core";
import { identity } from "@botlake/extension-identity";
import { defineProbe, work } from "@botlake/extension-work";
import { z } from "zod";

const actor = "running-stiff-mackerel";
const quiet = defineProbe({
  name: "quiet",
  description: "Never clears",
  params: z.object({}),
  policy: { everyMs: 3_600_000, maxAttempts: 5, timeoutMs: 1000 },
  run: async () => ({ outcome: "failed", message: "Still waiting" }),
});
const everything = {
  showDescription: true,
  showFindings: true,
  showCriteria: true,
  showHistory: true,
};

let dir: string;
let database: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "botlake-work-migration-"));
  database = join(dir, "world.db");
  new Graph(database, () => crypto.randomUUID()).close();
  const db = new Database(database);
  db.run(await Bun.file(join(import.meta.dir, "fixtures/work-0.7.6.sql")).text());
  db.close();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("older Work gains explicit unknown states and keeps every recorded fact", async () => {
  const before = contents();
  await lake(async () => {});
  const after = contents();
  expect(after.nodes).toEqual(before.nodes);
  expect(after.edges).toEqual(before.edges);
  const added = after.attributes.filter((row) => !before.attributes.includes(row));
  expect(after.attributes.filter((row) => before.attributes.includes(row))).toEqual(
    before.attributes,
  );
  expect(added.every((row) => !/accepted|approve|"by"/u.test(row))).toBe(true);

  await lake(async (call) => {
    const task = await call({ command: "show", id: "legacy-done", ...everything });
    expect(task).toMatchObject({
      item: {
        purpose: "not-recorded",
        state: "closed",
        revision: 15,
        created: { status: "not-recorded", at: "2026-01-01T00:02:00.000Z" },
        acceptanceCriteria: [
          { state: "resolved", resolution: { text: "Correction: covered by fuzzing" } },
          { state: "resolved", resolution: { text: "Docs fixed" } },
        ],
      },
      resources: [],
      history: {
        assignments: [
          { assignee: actor, release: { by: "coordinator", reason: "Waiting for CI" } },
          { assignee: "named-helper", release: { reason: "Out of time" } },
          { assignee: actor, by: "coordinator", release: { reason: "closed" } },
        ],
        criteria: [{ changes: { length: 2 } }, { changes: { length: 3 } }],
        closures: [{ by: actor }, { by: "closer" }],
        reopenings: [{ by: "reporter", reason: "Regression found" }],
        notes: [{ source: "work", text: "PR https://example.test/pr/7 merged.\nAll approved." }],
      },
    });
    expect(task).not.toHaveProperty("item.delivery");
    expect(task).not.toHaveProperty("item.acceptance");
    const { participants } = z
      .object({ participants: z.array(z.record(z.string(), z.unknown())) })
      .parse(task);
    expect(participants).toContainEqual({
      name: actor,
      roles: ["assignee", "criteria", "closer"],
      kind: "identity",
      nodeId: "legacy-session",
    });
    expect(participants).toContainEqual({
      name: "named-helper",
      roles: ["assignee", "criteria"],
      kind: "named",
    });

    expect(await call({ command: "list", purpose: "not-recorded", state: "all" })).toMatchObject({
      total: 5,
    });
    expect(await call({ command: "show", id: "legacy-group" })).toMatchObject({
      item: { kind: "group", created: { status: "not-recorded" } },
    });
    expect(await call({ command: "show", id: "legacy-dropped", showHistory: true })).toMatchObject({
      history: { abandonments: [{ reason: "No longer needed" }] },
    });
  });
  // A second activation found nothing to add.
  expect(contents().attributes.filter((row) => row.includes("work/"))).toEqual(
    after.attributes.filter((row) => row.includes("work/")),
  );
});

test("older work classifies deliberately, without discarding criteria or inventing results", async () => {
  await lake(async (call, refused) => {
    expect(await refused({ command: "update", id: "legacy-done", purpose: "review" })).toContain(
      "--subject",
    );
    await call({ command: "update", id: "legacy-done", purpose: "implementation" });
    await call({
      command: "update",
      id: "legacy-review",
      purpose: "review",
      subject: "legacy-done",
    });
    expect(await call({ command: "show", id: "legacy-done", showCriteria: true })).toMatchObject({
      item: {
        state: "closed",
        delivery: { status: "not-recorded" },
        acceptance: { status: "not-recorded" },
        acceptanceCriteria: { length: 2 },
      },
      reviews: [{ id: "legacy-review", assessment: { status: "not-recorded" } }],
    });

    // Criteria authored before classification stay visible and still gate closure.
    await call({ command: "update", id: "legacy-open", purpose: "exploration" });
    const open = await call({ command: "show", id: "legacy-open", showCriteria: true });
    expect(open).not.toHaveProperty("item.acceptanceCriteria");
    const [criterion] = z
      .object({ item: z.object({ historicalCriteria: z.array(z.object({ id: z.string() })) }) })
      .parse(open).item.historicalCriteria;
    expect(await refused({ command: "close", id: "legacy-open" })).toContain("criterion");
    await call({
      command: "criterion",
      operation: "resolve",
      id: "legacy-open",
      criterion: criterion?.id,
      text: "Answered",
    });
    await call({ command: "close", id: "legacy-open" });

    // Only a missing purpose can be added to closed work.
    expect(
      await refused({ command: "update", id: "legacy-done", purpose: "exploration" }),
    ).toContain("Preserve completed scope");
    // An assignment made before the upgrade still releases with its own token.
    const held = z
      .object({ item: z.object({ assignment: z.object({ id: z.string() }) }) })
      .parse(await call({ command: "show", id: "legacy-assigned" }));
    expect(
      await call({
        command: "release",
        id: "legacy-assigned",
        assignmentId: held.item.assignment.id,
        reason: "Upgraded",
      }),
    ).toMatchObject({ released: true });
  });
});

test("older text and attached notes stay read-only history beside fresh findings", async () => {
  await lake(async (call, _refused, graph) => {
    // A closed exploration as the previous runtime left it, with its text in work/notes.
    const { id: spike } = z
      .object({ id: z.string() })
      .parse(await call({ command: "create", purpose: "exploration", title: "Compare" }));
    await call({ command: "close", id: spike });
    graph.db.query("INSERT INTO attributes VALUES (?, 'work/notes', ?, 0)").run(spike, '"B wins"');
    // A verdict recorded before rationales existed reads as having none.
    const { id: review } = z
      .object({ id: z.string() })
      .parse(await call({ command: "create", purpose: "review", subject: spike, title: "Check" }));
    await call({ command: "assess", id: review, verdict: "approve", rationale: "Seeded" });
    graph.db
      .query(
        "UPDATE attributes SET value = json_remove(value, '$.rationale') WHERE node_id = ? AND key = ?",
      )
      .run(review, "work/assessment");
    expect(await call({ command: "show", id: spike })).toMatchObject({
      reviews: [{ id: review, assessment: { verdict: "approve", rationale: null } }],
    });
    // Notes as graph.note stored them, a stray edge from something that is not one, and a
    // note-shaped node whose time is not ISO.
    const attach = (target: string, text: string, at: string) => {
      const attributes = { "note/text": text, "note/at": at };
      graph.connect(graph.add({ title: "Note", state: "closed", attributes }).id, target, "notes");
      return { source: "graph", text, at };
    };
    const late = attach("legacy-done", "Second", "2026-01-01T00:31:00.000Z");
    const early = attach("legacy-done", "First", "2026-01-01T00:30:00.000Z");
    const retained = {
      source: "work",
      text: "PR https://example.test/pr/7 merged.\nAll approved.",
    };
    graph.connect("legacy-session", "legacy-group", "notes");
    attach("legacy-group", "Undated", "yesterday");
    for (const [id, notes] of [
      ["legacy-done", [retained, early, late]],
      ["legacy-group", [attach("legacy-group", "Group", "2026-01-01T00:32:00.000Z")]],
      ["legacy-gate", [attach("legacy-gate", "Gate", "2026-01-01T00:33:00.000Z")]],
    ] as const)
      expect(await call({ command: "show", id, showHistory: true })).toMatchObject({
        history: { notes },
      });

    // Fresh findings start empty and leave retained text alone, also after classification.
    for (const [id, text] of [
      [spike, "B wins"],
      ["legacy-review", "LGTM, approve"],
    ]) {
      if (id === "legacy-review") await call({ command: "update", id, purpose: "exploration" });
      expect(await call({ command: "show", id, showFindings: true })).toMatchObject({
        item: { findings: null },
      });
      await call({ command: "update", id, findings: "Fresh answer" });
      expect(await call({ command: "show", id, ...everything })).toMatchObject({
        item: { findings: "Fresh answer" },
        history: { notes: [{ source: "work", text }] },
      });
    }
  });
  const written = contents();
  await lake(async () => {});
  await lake(async () => {});
  expect(contents()).toEqual(written);
});

// -- Private helpers --

async function lake(
  run: (
    call: (input: unknown) => Promise<unknown>,
    refused: (input: unknown) => Promise<string>,
    graph: Graph,
  ) => Promise<void>,
): Promise<void> {
  const runtime = new Runtime({ database, workspace: dir });
  await runtime.start([identity(), work({ probes: [quiet] })]);
  const call = (input: unknown) => runtime.invoke("work", input, { identity: "upgrader" });
  try {
    const refused = async (input: unknown) => {
      try {
        await call(input);
      } catch (error) {
        return String(error);
      }
      throw new Error("Expected a refusal");
    };
    await run(call, refused, runtime.graph);
  } finally {
    await runtime.stop();
  }
}

/** Gate evaluation also writes on startup, so only its own status may differ. */
function contents(): { nodes: string[]; attributes: string[]; edges: string[] } {
  const db = new Database(database, { readonly: true });
  const rows = (sql: string): string[] =>
    db
      .query(sql)
      .all()
      .map((row) => JSON.stringify(row));
  try {
    return {
      nodes: rows("SELECT * FROM nodes WHERE id <> 'legacy-gate' ORDER BY id"),
      attributes: rows("SELECT * FROM attributes WHERE key <> 'work/status' ORDER BY node_id, key"),
      edges: rows("SELECT * FROM edges ORDER BY from_id, to_id"),
    };
  } finally {
    db.close();
  }
}

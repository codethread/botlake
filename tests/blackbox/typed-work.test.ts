import { expect, test } from "bun:test";

import { z } from "zod";

import { system } from "./fixtures/system.ts";

const identifier = z.object({ id: z.string() });
const participants = z
  .object({ participants: z.array(z.record(z.string(), z.unknown())) })
  .transform((detail) => detail.participants);
const claimed = z.object({ assignment: identifier });

test("a delivery is reviewed, reworked, accepted and closed as separate facts", async () => {
  await using host = await lake();
  const { bl, refused, create } = host;

  // Every task states its purpose and carries only that purpose's fields.
  expect(await refused("work", "create", "Unclear")).toContain("implementation");
  expect(
    await refused("work", "create", "Spike", "--purpose", "exploration", "--criterion", "Tested"),
  ).toContain("acceptanceCriteria");
  expect(await refused("work", "create", "Look", "--purpose", "review")).toContain("subject");

  const group = await create("Parser", "--kind", "group", "--resource", "worktree=/work/parser");
  const build = await create(
    "Build the parser",
    "--purpose",
    "implementation",
    "--parent",
    group,
    "--criterion",
    "Parses nested input",
    "--resource",
    "branch=owner/repo:parser",
  );
  const first = claimed.parse(await bl("work", "claim", build, "--assignee", "builder"));

  // A delivery names a resource and a fixed revision, never a branch.
  expect(
    await refused(
      "work",
      "deliver",
      "change",
      build,
      "--resource",
      "branch",
      "--base",
      "main",
      "--head",
      "aaaaaaa",
    ),
  ).toContain("not a branch");
  await bl(
    "work",
    "deliver",
    "change",
    build,
    "--resource",
    "branch",
    "--base",
    "1111111",
    "--head",
    "aaaaaaa",
    "--by",
    "builder",
  );

  // The review blocks the implementation, reads it live and is not blocked by it.
  const review = await create(
    "Review the parser",
    "--purpose",
    "review",
    "--subject",
    build,
    "--dependent",
    build,
  );
  await bl(
    "work",
    "release",
    build,
    "--assignment-id",
    first.assignment.id,
    "--reason",
    "Waiting for review",
    "--by",
    "builder",
  );
  expect(await bl("work", "show", build)).toMatchObject({
    ready: false,
    item: { assignee: null, acceptance: { status: "pending" } },
  });
  expect(await bl("work", "show", review, "--show-criteria")).toMatchObject({
    ready: true,
    item: { subject: build, assessment: { status: "pending" } },
    subject: {
      acceptanceCriteria: [{ condition: "Parses nested input" }],
      delivery: { revision: { head: "aaaaaaa" }, resource: { name: "branch", source: build } },
      resources: [
        { name: "branch", source: build },
        { name: "worktree", source: group, target: "/work/parser" },
      ],
    },
  });

  expect(await refused("work", "close", review)).toContain("work assess");
  expect(await bl("work", "show", build)).toMatchObject({ ready: false });
  // Closing a negative review frees the implementation without accepting it.
  expect(await refused("work", "assess", review, "changes-needed")).toContain("rationale");
  await bl("work", "assess", review, "changes-needed", "--rationale", "Fails", "--by", "reviewer");
  expect(await bl("work", "close", review, "--by", "reviewer")).toMatchObject({
    assessment: "recorded",
  });
  expect(await bl("work", "list", "--view", "available")).toMatchObject({
    items: [{ id: build, purpose: "implementation" }],
  });
  expect(await bl("work", "show", build)).toMatchObject({
    item: { acceptance: { status: "pending" } },
    reviews: [{ id: review, state: "closed", assessment: { rationale: "Fails" } }],
  });

  // Rework by the same actor is another episode; the reopened review waits on it again.
  await bl("work", "claim", build, "--assignee", "builder");
  await bl(
    "work",
    "deliver",
    "change",
    build,
    "--resource",
    "branch",
    "--base",
    "1111111",
    "--head",
    "bbbbbbb",
    "--by",
    "builder",
  );
  await bl("work", "reopen", review, "--reason", "Reworked to bbbbbbb");
  expect(await bl("work", "show", build)).toMatchObject({ ready: false });
  expect(await bl("work", "show", review)).toMatchObject({
    subject: { delivery: { revision: { head: "bbbbbbb" } } },
    item: { assessment: { verdict: "changes-needed", rationale: "Fails" } },
  });
  await bl("work", "assess", review, "approve", "--rationale", "Fixed", "--by", "reviewer");
  await bl("work", "close", review, "--by", "reviewer");

  // Acceptance is its own decision and does not replace criteria or closure.
  expect(
    await refused("work", "decide", "accept", build, "--rationale", "Good", "--review", group),
  ).toContain("subject");
  await bl(
    "work",
    "decide",
    "accept",
    build,
    "--rationale",
    "Approved",
    "--review",
    review,
    "--by",
    "lead",
  );
  expect(await refused("work", "close", build)).toContain("criterion");
  const criterion = z
    .object({ item: z.object({ acceptanceCriteria: z.array(identifier).length(1) }) })
    .parse(await bl("work", "show", build, "--show-criteria")).item.acceptanceCriteria[0]?.id;
  await bl("work", "criterion", "resolve", build, String(criterion), "Covered by tests");
  await bl("work", "deliver", "snapshot", build, "--resource", "branch", "--commit", "ccccccc");
  expect(await bl("work", "close", build, "--by", "lander")).toMatchObject({
    acceptance: "accepted",
  });

  const finished = await bl("work", "show", build, "--show-history");
  expect(finished).toMatchObject({
    item: {
      created: { status: "recorded", by: "fixture" },
      acceptance: { status: "accepted", by: "lead", reviews: [review] },
      closedBy: "lander",
      assignee: null,
    },
    history: {
      assignments: [
        { assignee: "builder", release: { reason: "Waiting for review" } },
        { assignee: "builder", release: { reason: "closed", by: "lander" } },
      ],
    },
  });
  expect(participants.parse(finished)).toContainEqual({
    name: "lead",
    roles: ["decider"],
    kind: "named",
  });
}, 30_000);

test("implementation closure allows a later decision; an inconclusive verdict completes a review", async () => {
  await using host = await lake();
  const { bl, create, refused } = host;
  const build = await create("Restart the service", "--purpose", "implementation");
  expect(await bl("work", "close", build)).toMatchObject({ acceptance: "pending" });
  const review = await create("Check it", "--purpose", "review", "--subject", build);
  await bl("work", "assess", review, "cannot-assess", "--rationale", "No logs");
  expect(await bl("work", "close", review)).toMatchObject({ assessment: "recorded" });
  expect(await refused("work", "assess", review, "pending")).toContain("Reopen");

  await bl("work", "resource", "add", build, "document", "https://example.test/log");
  await bl("work", "deliver", "unversioned", build, "--resource", "document");
  await bl("work", "decide", "reject", build, "--rationale", "Still failing");
  expect(await bl("work", "show", build)).toMatchObject({
    item: {
      state: "closed",
      delivery: { revision: { kind: "unversioned" } },
      acceptance: { status: "rejected", reviews: [] },
    },
  });
}, 30_000);

test("a cited review stays with its subject until the decision is revised", async () => {
  await using host = await lake();
  const { bl, create, refused } = host;
  const first = await create("First change", "--purpose", "implementation");
  const next = await create("Next change", "--purpose", "implementation");
  const review = await create("Check", "--purpose", "review", "--subject", first);
  await bl("work", "assess", review, "approve", "--rationale", "Checked");
  await bl("work", "decide", "accept", first, "--rationale", "Checked", "--review", review);
  await bl("work", "assess", review, "pending");
  expect(await refused("work", "update", review, "--subject", next)).toContain("cites");
  expect(await refused("work", "update", review, "--purpose", "exploration")).toContain("cites");
  expect(await bl("work", "show", first)).toMatchObject({
    item: { acceptance: { status: "accepted", reviews: [review] } },
    reviews: [{ id: review }],
  });
  await bl("work", "decide", "pending", first);
  await bl("work", "update", review, "--subject", next);
  expect(await bl("work", "show", next)).toMatchObject({ reviews: [{ id: review }] });
}, 30_000);

test("resources are found through their group and cannot leave a delivery dangling", async () => {
  await using host = await lake();
  const { bl, refused, create } = host;
  const outer = await create(
    "Outer",
    "--kind",
    "group",
    "--resource",
    "plan=https://example.test/p",
  );
  const inner = await create("Inner", "--kind", "group", "--parent", outer);
  const task = await create("Release", "--purpose", "implementation", "--parent", inner);
  await create("Elsewhere", "--purpose", "exploration");
  const pr = identifier.parse(
    await bl("work", "resource", "add", inner, "pr", "https://example.test/pull/1"),
  ).id;
  await bl("work", "resource", "add", inner, "pr", "https://example.test/pull/2");

  const found = z
    .object({
      items: z.array(
        identifier.extend({
          resources: z.array(z.object({ name: z.string(), source: z.string() })),
        }),
      ),
    })
    .parse(await bl("work", "list", "--resource", "example.test/p", "--show-resources")).items;
  expect(found.map(({ id }) => id).toSorted()).toEqual([inner, outer, task].toSorted());
  expect(found.find(({ id }) => id === task)?.resources).toEqual([
    { name: "pr", source: inner },
    { name: "pr", source: inner },
    { name: "plan", source: outer },
  ]);
  // Prose search finds where a resource is recorded, not everything that inherits it.
  expect(await bl("work", "list", "--search", "pull/1")).toMatchObject({
    items: [{ id: inner }],
    total: 1,
  });

  const version = ["work", "deliver", "version", task, "--version", "1.2.0", "--resource"];
  expect(await refused(...version, "pr")).toContain("Several resources");
  await bl(...version, pr);
  expect(await refused("work", "resource", "remove", inner, pr)).toContain("delivery refers");
  // The recorded delivery keeps its resource after the task leaves the group.
  await bl("work", "resource", "update", inner, pr, "--target", "https://example.test/pull/9");
  await bl("work", "move", task, "--root");
  expect(await bl("work", "show", task)).toMatchObject({
    resources: [],
    item: {
      delivery: {
        revision: { version: "1.2.0" },
        resource: { id: pr, target: "https://example.test/pull/9", source: inner },
      },
    },
  });
  await bl("work", "deliver", "pending", task);
  await bl("work", "resource", "remove", inner, pr);
}, 30_000);

test("subjects stay reviewable and cannot be forged through generic graph writes", async () => {
  await using host = await lake();
  const { bl, refused, create } = host;
  const spike = await create("Compare engines", "--purpose", "exploration");
  const review = await create("Check the comparison", "--purpose", "review", "--subject", spike);
  expect(
    await refused("work", "create", "Meta", "--purpose", "review", "--subject", review),
  ).toContain("implementation or exploration");
  expect(
    await refused("work", "update", spike, "--purpose", "review", "--subject", spike),
  ).toContain("cannot become a review");
  expect(await refused("edge", "remove", review, spike, "work/reviews")).toContain("Work API");

  // Correcting a purpose needs its recorded result withdrawn first.
  await bl("work", "assess", review, "approve", "--rationale", "Checked");
  expect(await refused("work", "update", review, "--purpose", "exploration")).toContain("pending");
  const other = await create("Another spike", "--purpose", "exploration");
  expect(await refused("work", "update", review, "--subject", other)).toContain("pending");
  await bl("work", "assess", review, "pending");
  await bl("work", "update", review, "--subject", other);
  expect(await bl("work", "show", other)).toMatchObject({ reviews: [{ id: review }] });
  await bl("work", "update", review, "--purpose", "exploration");
  expect(await bl("work", "show", spike)).toMatchObject({ reviews: [] });
  expect(await bl("work", "show", review)).not.toHaveProperty("item.subject");
}, 30_000);

test("only an exploration records findings, and they hold its purpose until cleared", async () => {
  await using host = await lake();
  const { bl, refused, create } = host;
  const spike = await create("Compare engines", "--purpose", "exploration", "--findings", "A wins");
  // A reviewer reads the subject's findings; a verdict needs its rationale and pending takes none.
  const review = await create("Check it", "--purpose", "review", "--subject", spike);
  const reviewed = await bl("work", "show", review, "--show-findings");
  expect(reviewed).toMatchObject({ counts: { findingLines: 0 }, subject: { findings: "A wins" } });
  expect(reviewed).not.toHaveProperty("item.findings");
  for (const verdict of [
    ["approve", "--rationale", " "],
    ["pending", "--rationale", "No"],
  ])
    expect(await refused("work", "assess", review, ...verdict)).toContain("rationale");

  const build = await create("Build it", "--purpose", "implementation");
  const group = await create("Context", "--kind", "group");
  expect(
    await refused("work", "create", "Fix", "--purpose", "implementation", "--findings", "x"),
  ).toContain("findings");
  for (const id of [build, review, group])
    expect(await refused("work", "update", id, "--findings", "x")).toContain("[work-purpose]");

  // Changing purpose waits for findings to be cleared, which removes them.
  const change = ["work", "update", spike, "--purpose", "implementation"];
  expect(await refused(...change)).toMatch(/\[work-purpose\].*--findings ""/u);
  await bl("work", "update", spike, "--findings", "");
  expect(await bl("work", "show", spike, "--show-findings")).toMatchObject({
    item: { findings: null },
  });
  await bl(...change);
}, 30_000);

// -- Private helpers --

async function lake() {
  const host = await system();
  const workspace = await host.workspace("typed-work", [
    "@botlake/extension-batteries",
    "@botlake/extension-identity",
    "@botlake/extension-work",
  ]);
  await host.botlake(["lake", "start", "--workspace", workspace]);
  const bl = (...args: string[]) => host.cli(["--workspace", workspace, ...args]);
  return {
    bl,
    refused: async (...args: string[]) =>
      z.string().parse(await host.cli(["--workspace", workspace, ...args], false)),
    create: async (title: string, ...flags: string[]) =>
      identifier.parse(await bl("work", "create", title, ...flags)).id,
    [Symbol.asyncDispose]: () => host.close(),
  };
}

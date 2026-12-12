// Disposable black-box smoke for the Workflow/Work ownership seam.
import assert from "node:assert/strict";
import { join } from "node:path";

import { attributesSchema, q } from "@botlake/core";
import { workflowAttributes } from "@botlake/extension-workflow";
import { z } from "zod";

import { system } from "../tests/blackbox/fixtures/system.ts";
import { writeWorkflowExtension } from "../tests/blackbox/fixtures/workflows.ts";

const idResult = z.object({ id: z.string() });
const summary = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["ready", "blocked", "done"]),
  actionPending: z.boolean(),
});
const runView = z.object({
  run: z.object({
    id: z.string(),
    context: z.string(),
    title: z.string(),
    status: z.enum(["active", "blocked", "complete"]),
  }),
  tasks: z.array(summary),
  history: z.array(z.object({ id: z.string(), title: z.string(), choice: z.string() })),
  taskPage: z.object({ total: z.number(), nextOffset: z.number().nullable() }),
  historyPage: z.object({ total: z.number(), nextOffset: z.number().nullable() }),
});
const workDetail = z.object({
  item: z.object({
    id: z.string(),
    kind: z.enum(["task", "group"]),
    title: z.string(),
    state: z.enum(["open", "closed"]),
    assignment: z
      .object({ id: z.string(), assignee: z.string(), by: z.string() })
      .nullable()
      .optional(),
    acceptanceCriteria: z
      .array(z.object({ id: z.string(), condition: z.string(), state: z.string() }))
      .optional(),
  }),
  context: z.array(z.object({ id: z.string(), kind: z.literal("group") })).optional(),
  prerequisites: z.array(z.object({ id: z.string(), state: z.enum(["open", "closed"]) })),
  ready: z.boolean(),
});

const host = await system();
try {
  const workspace = await host.workspace("workflow-smoke", [
    "@botlake/extension-batteries",
    "@botlake/extension-identity",
    "@botlake/extension-work",
    "./workflow-extension.ts",
  ]);
  await Bun.write(
    join(workspace, "untyped.ts"),
    `
import { defineWorkflow } from "@botlake/extension-workflow";
import { setup } from "xstate";
import { z } from "zod";
const machine = setup({}).createMachine({
  initial: "first",
  states: { first: { meta: { title: "No purpose", commands: { next: "NEXT" }, task: () => ({ instructions: "Never published" }) } } },
});
export const workflow = defineWorkflow({ name: "untyped", version: "1.0.0", description: "Omits a Work purpose", inputSchema: z.object({}), commandSchemas: { next: z.object({}) }, runBrief: () => ({ title: "Untyped", description: "" }), machine });
`,
  );
  await Bun.write(
    join(workspace, "rollback.ts"),
    `
import { defineWorkflow } from "@botlake/extension-workflow";
import { setup } from "xstate";
import { z } from "zod";
const inputSchema = z.object({});
const commandSchemas = { next: z.object({ proof: z.string().min(1) }) };
function runBrief() { return { title: "Atomic rollback", description: "No partial work effects" }; }
const machine = setup({}).createMachine({
  initial: "first",
  states: {
    first: {
      meta: {
        title: "Human proof", purpose: "implementation", commands: { next: "NEXT" },
        task: () => ({ instructions: "Record evidence", acceptanceCriteria: ["Record findings"], audience: "HITL", assignee: "human", priority: "P0" }),
      },
      on: { NEXT: "second" },
    },
    second: { meta: { title: "Rejected publication", purpose: "implementation", commands: { next: "DONE" }, task: () => { throw new Error("publication rejected"); } }, on: { DONE: "done" } },
    done: { type: "final" },
  },
});
export const workflow = defineWorkflow({ name: "rollback", version: "1.0.0", description: "Atomic rollback", inputSchema, commandSchemas, runBrief, machine });
`,
  );
  await Bun.write(
    join(workspace, "caller-attribution.ts"),
    `
import { defineWorkflow } from "@botlake/extension-workflow";
import { setup } from "xstate";
import { z } from "zod";
const inputSchema = z.object({});
const commandSchemas = { next: z.object({}), finish: z.object({}) };
function runBrief() { return { title: "Caller attribution", description: "Retain invocation authorship" }; }
const authored = (instructions, assignee) => ({ instructions, acceptanceCriteria: ["Recorded"], assignee });
const machine = setup({}).createMachine({
  initial: "initial",
  states: {
    initial: { meta: { title: "Initial attributed", purpose: "implementation", commands: { next: "NEXT" }, task: () => authored("Initial", "initial-subject") }, on: { NEXT: "later" } },
    later: { meta: { title: "Later attributed", purpose: "implementation", commands: { finish: "FINISH" }, task: () => authored("Later", "later-subject") }, on: { FINISH: "done" } },
    done: { type: "final" },
  },
});
export const workflow = defineWorkflow({ name: "caller-attribution", version: "1.0.0", description: "Caller attribution", inputSchema, commandSchemas, runBrief, machine });
`,
  );
  await Bun.write(
    join(workspace, "native-values.ts"),
    `
import { defineWorkflow } from "@botlake/extension-workflow";
import { setup } from "xstate";
import { z } from "zod";
const inputSchema = z.object({ nullable: z.null(), nested: z.object({ value: z.null() }), items: z.array(z.null()) });
const commandSchemas = { finish: z.json() };
function runBrief() { return { title: "Native values", description: "Preserve authored JSON" }; }
const machine = setup({ types: { input: {} as z.infer<typeof inputSchema>, context: {} as z.infer<typeof inputSchema> } }).createMachine({
  context: ({ input }) => input,
  initial: "task",
  states: {
    task: {
      meta: {
        title: "Native JSON task", purpose: "implementation", commands: { finish: "FINISH" },
        task: () => ({ instructions: "Publish native values", attributes: { "consumer/data": { nullable: null, nested: { value: null }, items: [null] }, "consumer/opt-in": true }, evidence: { label: "native", nullable: null, nested: { value: null } } }),
      },
      on: { FINISH: "done" },
    },
    done: { type: "final" },
  },
});
export const workflow = defineWorkflow({ name: "native-values", version: "1.0.0", description: "Native values", inputSchema, commandSchemas, runBrief, machine });
`,
  );
  await writeWorkflowExtension(workspace, [
    "@botlake/extension-workflow/examples/parallel",
    "@botlake/extension-workflow/examples/nested-machines",
    "./rollback.ts",
    "./caller-attribution.ts",
    "./native-values.ts",
    "./untyped.ts",
  ]);
  await host.botlake(["lake", "start", "--workspace", workspace]);
  const cli = (args: string[], ok = true) => host.cli(["--workspace", workspace, ...args], ok);
  const showRun = async (id: string) => runView.parse(await cli(["workflow", "show", id]));
  const task = (view: z.infer<typeof runView>, title: string) =>
    z.string().parse(view.tasks.find((candidate) => candidate.title === title)?.id);
  const catalog = z
    .array(z.object({ name: z.string(), version: z.string(), description: z.string() }))
    .parse(await cli(["workflow", "catalog"]));
  assert.deepEqual(
    catalog.map(({ name }) => name),
    ["caller-attribution", "native-values", "nested-machines", "parallel", "rollback", "untyped"],
  );
  assert.ok(catalog.every(({ version }) => version === "1.0.0"));
  assert.match(
    z.string().parse(await cli(["workflow", "start", "not-configured"], false)),
    /not configured/u,
  );

  // A visit that Work could not publish is refused before its run is saved.
  assert.match(
    z.string().parse(await cli(["workflow", "start", "untyped"], false)),
    /No purpose.* needs the fields of its Work purpose/u,
  );
  assert.equal(
    z.object({ total: z.number() }).parse(await cli(["work", "list", "--state", "all"])).total,
    0,
  );

  const attributed = runView.parse(
    await cli([
      "--identity",
      "explicit-workflow-caller",
      "workflow",
      "start",
      "caller-attribution",
    ]),
  );
  const initialAttributed = task(attributed, "Initial attributed");
  const initialWork = workDetail.parse(
    await cli(["work", "show", initialAttributed, "--show-criteria"]),
  );
  assert.deepEqual(initialWork.item.assignment, {
    id: initialWork.item.assignment?.id,
    assignee: "initial-subject",
    by: "explicit-workflow-caller",
  });
  const initialCriterion = initialWork.item.acceptanceCriteria?.[0]?.id;
  assert.ok(initialCriterion !== undefined);
  await cli(["work", "criterion", "resolve", initialAttributed, initialCriterion, "Recorded"]);
  const advanced = runView.parse(
    await cli(["workflow", "complete", initialAttributed, "next", "--data", "{}"]),
  );
  const laterAttributed = task(advanced, "Later attributed");
  const laterWork = workDetail.parse(
    await cli(["work", "show", laterAttributed, "--show-criteria"]),
  );
  assert.deepEqual(laterWork.item.assignment, {
    id: laterWork.item.assignment?.id,
    assignee: "later-subject",
    by: "fixture",
  });
  assert.equal(laterWork.item.acceptanceCriteria?.[0]?.condition, "Recorded");

  const started = runView.parse(await cli(["workflow", "start", "parallel"]));
  const prepare = task(started, "Prepare change");
  const prepareWork = workDetail.parse(await cli(["work", "show", prepare, "--show-context"]));
  assert.equal(prepareWork.item.kind, "task");
  assert.equal(prepareWork.context?.[0]?.id, started.run.context);

  const prerequisite = idResult.parse(
    await cli([
      "work",
      "create",
      "Independent prerequisite",
      "--purpose",
      "implementation",
      "--parent",
      started.run.context,
    ]),
  ).id;
  await cli(["work", "link", prepare, prerequisite, "--relation", "depends-on"]);
  assert.equal((await showRun(started.run.id)).tasks[0]?.status, "blocked");
  assert.match(
    z.string().parse(await cli(["workflow", "complete", prepare, "next"], false)),
    /prerequisite/iu,
  );
  await cli(["work", "close", prerequisite]);

  await cli(["work", "claim", prepare, "--assignee", "human-reviewer"]);
  assert.equal(
    z
      .object({ item: z.object({ assignee: z.string().nullable() }) })
      .parse(await cli(["work", "show", prepare])).item.assignee,
    "human-reviewer",
  );

  // Generic closure is deliberately inert. Explicit completion may consume that closed visit later.
  await cli(["work", "close", prepare]);
  assert.equal(
    (await showRun(started.run.id)).tasks.find(({ id }) => id === prepare)?.actionPending,
    true,
  );
  assert.equal((await showRun(started.run.id)).history.length, 0);
  const branches = runView.parse(await cli(["workflow", "complete", prepare, "next"]));
  assert.deepEqual(branches.tasks.map(({ title }) => title).toSorted(), [
    "Implement API",
    "Write docs",
  ]);
  assert.equal(branches.history[0]?.id, prepare);

  // Matching raw retries are idempotent; a conflicting retry is rejected.
  assert.deepEqual(runView.parse(await cli(["workflow", "complete", prepare, "next"])), branches);
  assert.match(
    z.string().parse(await cli(["workflow", "complete", prepare, "approved"], false)),
    /different saved original result/iu,
  );

  await host.botlake(["lake", "restart", "--workspace", workspace]);
  assert.deepEqual(await showRun(started.run.id), branches);
  assert.match(
    z
      .string()
      .parse(
        await cli(["work", "reopen", prepare, "--reason", "attempt consumed recovery"], false),
      ),
    /consumed/iu,
  );

  const complete = async (id: string, choice = "next") =>
    runView.parse(await cli(["workflow", "complete", id, choice]));
  const api = task(branches, "Implement API");
  const docs = task(branches, "Write docs");
  const verifying = await complete(api);
  assert.equal(task(verifying, "Write docs"), docs);
  const checking = await complete(docs);
  const firstReview = task(checking, "Check docs");
  await cli(["work", "update", firstReview, "--notes", "Changes requested: fix the usage example"]);
  const revised = await complete(firstReview, "revise");
  const rewrite = task(revised, "Write docs");
  assert.notEqual(rewrite, docs);
  const secondReview = task(await complete(rewrite), "Check docs");
  assert.notEqual(secondReview, firstReview);
  const oldReview = z
    .object({ item: z.object({ state: z.literal("closed"), notes: z.string() }) })
    .parse(await cli(["work", "show", firstReview, "--show-notes"]));
  assert.match(oldReview.item.notes, /Changes requested/iu);
  const docsDone = await complete(secondReview, "approved");
  assert.equal(
    docsDone.tasks.some(({ title }) => title === "Hand off change"),
    false,
  );
  const handoff = task(await complete(task(docsDone, "Verify API")), "Hand off change");
  const done = await complete(handoff);
  assert.equal(done.run.status, "complete");
  assert.equal(
    workDetail.parse(await cli(["work", "show", done.run.context])).item.state,
    "closed",
  );
  const firstPage = runView.parse(await cli(["workflow", "show", done.run.id, "--limit", "2"]));
  assert.equal(firstPage.history.length, 2);
  assert.equal(firstPage.historyPage.nextOffset, 2);
  const nextPage = runView.parse(
    await cli(["workflow", "show", done.run.id, "--limit", "2", "--history-offset", "2"]),
  );
  assert.equal(
    nextPage.history.some(({ id }) => firstPage.history.some((old) => old.id === id)),
    false,
  );

  // Private execution checkpoints and decision evidence cannot be forged or erased through Batteries.
  for (const [command, input] of [
    ["update", { id: done.run.id, attributes: { [workflowAttributes.snapshot]: "{}" } }],
    ["update", { id: firstReview, attributes: { [workflowAttributes.result]: "{}" } }],
    [
      "set-attributes",
      {
        id: firstReview,
        attributes: { [workflowAttributes.result]: { choice: "forged", data: null } },
      },
    ],
    ["burn", { ids: [done.run.id] }],
    ["archive", { id: done.run.id, keys: [workflowAttributes.snapshot] }],
  ] as const)
    assert.ok(
      z.string().parse(await host.bl(workspace, "node", { command, ...input }, false)).length > 0,
    );

  // Nested machine routing restores after restart. Context and business scope can outlive execution.
  const business = idResult.parse(
    await cli(["work", "create", "Business scope", "--kind", "group"]),
  ).id;
  let nested = runView.parse(
    await cli(["workflow", "start", "nested-machines", "--parent", business]),
  );
  const followup = idResult.parse(
    await cli([
      "work",
      "create",
      "Independent follow-up",
      "--purpose",
      "implementation",
      "--parent",
      nested.run.context,
    ]),
  ).id;
  const nestedApi = task(nested, "Implement API");
  const nestedInterface = task(nested, "Implement interface");
  const nestedContext = workDetail.parse(
    await cli(["work", "show", nestedApi, "--show-context"]),
  ).context;
  assert.ok(nestedContext !== undefined);
  nested = await complete(nestedApi);
  await host.botlake(["lake", "restart", "--workspace", workspace]);
  assert.deepEqual(await showRun(nested.run.id), nested);
  nested = await complete(nestedInterface);
  const reviewItem = z.object({
    item: z.object({ purpose: z.literal("review"), subject: z.string(), state: z.literal("open") }),
  });
  for (const [title, subject] of [
    ["Verify API", nestedApi],
    ["Verify interface", nestedInterface],
  ] as const) {
    const review = task(nested, title);
    assert.match(
      z.string().parse(await cli(["workflow", "complete", review, "next"], false)),
      /\[work-assessment\]/u,
    );
    assert.deepEqual(await showRun(nested.run.id), nested);
    assert.equal(reviewItem.parse(await cli(["work", "show", review])).item.subject, subject);
    await cli(["work", "assess", review, "approve"]);
    nested = await complete(review);
  }
  nested = await complete(task(nested, "Summarize both branches"));
  assert.equal(nested.run.status, "complete");
  assert.equal(
    workDetail.parse(await cli(["work", "show", nested.run.context])).item.state,
    "open",
  );
  assert.equal(workDetail.parse(await cli(["work", "show", business])).item.state, "open");
  await cli(["work", "close", followup]);
  await cli(["work", "close", nested.run.context]);
  assert.equal(workDetail.parse(await cli(["work", "show", business])).item.state, "open");

  // Authored values are queryable native JSON; only the execution snapshot is opaque.
  const input = { nullable: null, nested: { value: null }, items: [null] };
  const native = runView.parse(
    await cli(["workflow", "start", "native-values", "--input", JSON.stringify(input)]),
  );
  const nativeTask = task(native, "Native JSON task");
  const attributes = async (id: string) =>
    z
      .object({ attributes: attributesSchema })
      .parse(await host.bl(workspace, "node", { command: "show", id })).attributes;
  const runAttributes = await attributes(native.run.id);
  assert.equal(typeof runAttributes[workflowAttributes.definition], "object");
  assert.equal(typeof runAttributes[workflowAttributes.snapshot], "string");
  const published = await attributes(nativeTask);
  assert.deepEqual(published[workflowAttributes.context], input);
  assert.deepEqual(published["consumer/data"], input);
  assert.equal(published["consumer/opt-in"], true);
  assert.equal(published["evidence"], undefined);
  assert.deepEqual(
    z.object({ evidence: z.unknown() }).parse(published[workflowAttributes.meta]).evidence,
    {
      label: "native",
      nullable: null,
      nested: { value: null },
    },
  );
  const matching = z.object({ nodes: z.array(idResult) }).parse(
    await host.bl(workspace, "node", {
      command: "list",
      where: q.eq(q.attr(workflowAttributes.meta, "evidence", "label"), "native"),
    }),
  );
  assert.ok(matching.nodes.some(({ id }) => id === nativeTask));
  const result = { nullable: null, nested: { value: null } };
  const completed = await cli([
    "workflow",
    "complete",
    nativeTask,
    "finish",
    "--data",
    JSON.stringify(result),
  ]);
  assert.deepEqual((await attributes(nativeTask))[workflowAttributes.result], {
    choice: "finish",
    data: result,
  });
  await host.botlake(["lake", "restart", "--workspace", workspace]);
  assert.deepEqual((await attributes(nativeTask))[workflowAttributes.context], input);
  assert.deepEqual(
    await cli(["workflow", "complete", nativeTask, "finish", "--data", JSON.stringify(result)]),
    completed,
  );
  assert.match(
    z
      .string()
      .parse(await cli(["workflow", "complete", nativeTask, "finish", "--data", "null"], false)),
    /different saved original result/iu,
  );
  const nullable = runView.parse(
    await cli(["workflow", "start", "native-values", "--input", JSON.stringify(input)]),
  );
  const nullableTask = task(nullable, "Native JSON task");
  await cli(["workflow", "complete", nullableTask, "finish", "--data", "null"]);
  assert.deepEqual((await attributes(nullableTask))[workflowAttributes.result], {
    choice: "finish",
    data: null,
  });

  // A failed next-publication rolls back closure, assignment release, checkpoint and authored result.
  const rollback = runView.parse(await cli(["workflow", "start", "rollback"]));
  const proof = task(rollback, "Human proof");
  const humanQueue = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(await cli(["work", "list", "--view", "human", "--assignee", "human"]));
  assert.ok(humanQueue.items.some(({ id }) => id === proof));
  assert.match(
    z
      .string()
      .parse(
        await cli(["workflow", "complete", proof, "next", "--data", '{"proof":"recorded"}'], false),
      ),
    /criterion/iu,
  );
  const proofCriterion = z
    .object({ item: z.object({ acceptanceCriteria: z.array(z.object({ id: z.string() })) }) })
    .parse(await cli(["work", "show", proof, "--show-criteria"])).item.acceptanceCriteria[0];
  if (proofCriterion === undefined) throw new Error("Missing authored criterion");
  await cli(["work", "criterion", "resolve", proof, proofCriterion.id, "Met: findings recorded"]);
  const before = await cli(["work", "show", proof, "--show-history"]);
  assert.match(
    z
      .string()
      .parse(
        await cli(["workflow", "complete", proof, "next", "--data", '{"proof":"recorded"}'], false),
      ),
    /publication rejected/iu,
  );
  assert.deepEqual(await cli(["work", "show", proof, "--show-history"]), before);
  assert.deepEqual(await showRun(rollback.run.id), rollback);

  console.log(
    JSON.stringify(
      {
        ok: true,
        verified: [
          "shared Work model, private execution, prerequisite gating and common assignment ledger",
          "normalized start and completion callers author initial and later tasks without changing assignees",
          "inert generic closure remains discoverable as a pending authored action",
          "parallel branch independence, explicit outcomes, fresh revision visits and retained findings",
          "bounded action/decision pages with explicit continuation",
          "private checkpoint/result protection and consumed-visit recovery guard",
          "nested machines restore after restart and require a verdict before review completion",
          "native queryable attributes, inert metadata, context, locator and results preserve nulls and retry equality across restart",
          "business/context groups may outlive execution without false completion",
          "authored HITL routing and criteria, atomic rollback of all completion effects",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await host.close();
}

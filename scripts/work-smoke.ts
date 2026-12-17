// Pack/install outside the checkout, exercise the real CLI, and remove every disposable lake.
import assert from "node:assert/strict";

import { attributesSchema, q } from "@botlake/core";
import { workAttributes } from "@botlake/extension-work";
import { z } from "zod";

import { system } from "../tests/blackbox/fixtures/system.ts";

const identifier = z.object({ id: z.string() });
const criterion = z.object({
  id: z.string(),
  condition: z.string(),
  state: z.enum(["open", "resolved"]),
  resolution: z.object({ text: z.string(), by: z.string(), at: z.string() }).nullable(),
});
const task = z.object({
  id: z.string(),
  kind: z.literal("task"),
  purpose: z.enum(["exploration", "implementation", "review"]),
  title: z.string(),
  description: z.string(),
  state: z.enum(["open", "closed"]),
  revision: z.number(),
  findings: z.string().nullable().optional(),
  created: z.object({ status: z.literal("recorded"), by: z.string() }),
  acceptanceCriteria: z.array(criterion).default([]),
  assignee: z.string().nullable(),
  assignment: z.object({ id: z.string(), assignee: z.string() }).nullable(),
  audience: z.enum(["AFK", "HITL"]),
  origin: z.enum(["planned", "unplanned"]),
  priority: z.string(),
  complexity: z.string().nullable(),
  scale: z.string().nullable(),
  precedent: z.array(z.string()).nullable(),
  closedBy: z.string().nullable(),
  closedAt: z.string().nullable(),
});
const group = z.object({
  id: z.string(),
  kind: z.literal("group"),
  title: z.string(),
  state: z.enum(["open", "closed"]),
});
const summary = z.strictObject({
  id: z.string(),
  kind: z.enum(["task", "group"]),
  purpose: z.enum(["exploration", "implementation", "review"]).nullable(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  ready: z.boolean(),
  assignee: z.string().nullable(),
  audience: z.string().nullable(),
  origin: z.string().nullable(),
  priority: z.string().nullable(),
  complexity: z.string().optional(),
  scale: z.string().optional(),
  precedentCount: z.number().optional(),
  iced: z.boolean().optional(),
  parent: z.string().nullable(),
  gate: z.object({ probe: z.string(), status: z.unknown() }).nullable(),
});
const page = z.object({
  items: z.array(summary),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const detail = z.object({
  item: z.discriminatedUnion("kind", [task, group]),
  context: z.array(group),
  ready: z.boolean(),
  prerequisites: z.array(summary),
  references: z.array(summary),
  members: page,
  history: z
    .object({
      assignments: z.array(
        z.object({
          id: z.string(),
          assignee: z.string(),
          release: z.object({ reason: z.string() }).nullable(),
        }),
      ),
      criteria: z.array(
        z.object({
          id: z.string(),
          changes: z.array(z.object({ kind: z.string(), text: z.string() })),
        }),
      ),
      closures: z.array(z.object({ by: z.string() })),
      reopenings: z.array(z.object({ reason: z.string() })),
    })
    .optional(),
});

const host = await system();
const evidence: string[] = [];
try {
  const workspace = await host.workspace("work-smoke", [
    "@botlake/extension-batteries",
    "@botlake/extension-identity",
    "@botlake/extension-work",
  ]);
  await host.botlake(["lake", "start", "--workspace", workspace]);
  const cli = (args: string[], ok = true) => host.cli(["--workspace", workspace, ...args], ok);
  const call = (input: unknown, ok = true) => host.bl(workspace, "work", input, ok);
  const create = async (title: string, fields: Record<string, unknown> = {}) =>
    identifier.parse(
      await call({
        command: "create",
        ...(fields["kind"] === "group" ? {} : { purpose: "implementation" }),
        title,
        by: "smoke",
        ...fields,
      }),
    ).id;
  const show = async (id: string, history = false) =>
    detail.parse(
      await cli([
        "work",
        "show",
        id,
        "--show-description",
        "--show-findings",
        "--show-criteria",
        "--show-context",
        ...(history ? ["--show-history"] : []),
      ]),
    );
  const list = async (fields: Record<string, unknown> = {}) =>
    page.parse(await call({ command: "list", ...fields }));
  const close = (id: string) => call({ command: "close", id, by: "smoke" });
  const failure = async (input: unknown, match: RegExp) => {
    assert.match(z.string().parse(await call(input, false)), match);
  };
  const ids = (result: z.infer<typeof page>) => result.items.map(({ id }) => id);

  // Zero-criterion investigation, findings written after closing and retrospective placement.
  const investigation = await create("Compare engines", {
    purpose: "exploration",
    description: "Research-first scope",
  });
  await close(investigation);
  const findings = "Candidate X is unsuitable; candidate Y remains viable.";
  await cli(["work", "update", investigation, "--findings", findings]);
  assert.equal(task.parse((await show(investigation)).item).findings, findings);
  const scope = await create("Workflow engine", {
    kind: "group",
    description: "Build reusable user-authored control flow",
  });
  await cli(["work", "move", investigation, "--parent", scope]);
  assert.equal((await show(investigation)).context[0]?.id, scope);
  assert.equal((await show(investigation)).item.state, "closed");
  assert.ok(ids(await list({ search: "candidate x" })).includes(investigation));
  evidence.push("optional criteria, closed-work findings search, retrospective shared context");

  // Parallel trials are independent; join readiness means settled work, not success.
  const trials = await create("Candidate trials", { kind: "group", parent: scope });
  const x = await create("Try X", { parent: trials });
  const y = await create("Try Y", { parent: trials });
  const delivery = await create("Build the selected approach", {
    parent: scope,
    prerequisites: [x, y],
  });
  const added = criterion.parse(
    await cli(["work", "criterion", "add", x, "Record a runnable result", "--by", "smoke"]),
  );
  assert.equal((await show(x)).ready, true);
  await failure({ command: "close", id: x, by: "smoke" }, /criterion/iu);
  await cli([
    "work",
    "criterion",
    "resolve",
    x,
    added.id,
    "Unmet: candidate cannot support the requirement",
    "--by",
    "reviewer",
  ]);
  await close(x);
  assert.equal((await show(delivery)).ready, false);
  assert.equal((await show(y)).item.state, "open");
  await close(y);
  assert.equal((await show(delivery)).ready, true);
  assert.equal((await show(delivery)).item.state, "open");
  evidence.push(
    "parallel prerequisites, late criteria, explicit unmet resolution, no downstream auto-completion",
  );

  // Groups are non-actionable, nested, closable prerequisites. Closing a leaf ignores siblings.
  await failure({ command: "claim", id: trials, assignee: "agent", by: "agent" }, /Only tasks/iu);
  await failure(
    {
      command: "create",
      purpose: "implementation",
      kind: "task",
      title: "Invalid child",
      parent: delivery,
    },
    /Only groups/iu,
  );
  await failure({ command: "close", id: scope, by: "smoke" }, /contained tasks/iu);
  await close(trials);
  const review = await create("Review both deliveries", {
    purpose: "review",
    subject: delivery,
    parent: scope,
    prerequisites: [trials, delivery],
    audience: "HITL",
    assignee: "human",
    priority: "P1",
  });
  const nextGroup = await create("Follow-on context", { kind: "group", prerequisites: [trials] });
  assert.equal((await show(nextGroup)).ready, true);
  await close(delivery);
  assert.ok(ids(await list({ view: "human", assignee: "human" })).includes(review));
  await cli(["work", "assess", review, "approve", "--rationale", "Ready", "--by", "human"]);
  await close(review);
  await close(scope);
  evidence.push(
    "group lifecycle, nested task closure guard, group prerequisites, routed human checkpoint",
  );

  // History-preserving recovery cannot silently resurrect work below a closed group.
  await failure(
    { command: "reopen", id: x, reason: "Correction", by: "editor" },
    /containing groups/iu,
  );
  await call({ command: "reopen", id: scope, reason: "Recovery", by: "editor" });
  await call({ command: "reopen", id: trials, reason: "Recovery", by: "editor" });
  await call({ command: "reopen", id: x, reason: "Correction", by: "editor" });
  assert.equal(task.parse((await show(x)).item).acceptanceCriteria[0]?.state, "resolved");
  await cli([
    "work",
    "criterion",
    "correct",
    x,
    added.id,
    "Correction: evidence was incomplete",
    "--by",
    "editor",
  ]);
  await cli(["work", "criterion", "reopen", x, added.id, "Reassess explicitly", "--by", "editor"]);
  await failure({ command: "close", id: x, by: "editor" }, /criterion/iu);
  await cli([
    "work",
    "criterion",
    "resolve",
    x,
    added.id,
    "No longer required; replace with production follow-up",
    "--by",
    "editor",
  ]);
  await close(x);
  const recovered = await show(x, true);
  assert.equal(recovered.history?.criteria[0]?.changes.length, 4);
  assert.equal(recovered.history.closures.length, 2);
  assert.equal(task.parse(recovered.item).acceptanceCriteria[0]?.condition, added.condition);
  await cli([
    "work",
    "criterion",
    "correct",
    x,
    added.id,
    "Historical annotation: replacement scope is recorded separately",
    "--by",
    "editor",
  ]);
  assert.equal((await show(x)).item.state, "closed");
  assert.equal((await show(x, true)).history?.criteria[0]?.changes.length, 5);
  evidence.push(
    "recovery retains conditions, prior assessments, closure attribution and explicit corrections",
  );

  // A shared human impediment survives assignment release; stale releases cannot steal ownership.
  const build = await create("Build remote demonstration");
  const claim = z
    .object({ assignment: z.object({ id: z.string() }) })
    .parse(await call({ command: "claim", id: build, assignee: "worker-one", by: "worker-one" }));
  const vpn = await create("Enable VPN", {
    audience: "HITL",
    origin: "unplanned",
    assignee: "human",
    priority: "P3",
  });
  await call({ command: "link", from: build, to: vpn, relation: "depends-on" });
  assert.ok(ids(await list({ view: "assigned" })).includes(build));
  assert.ok(ids(await list({ view: "waiting" })).includes(build));
  await call({
    command: "release",
    id: build,
    assignmentId: claim.assignment.id,
    reason: "Worker ended",
    by: "liveness",
  });
  assert.ok(!ids(await list({ view: "available" })).includes(build));
  assert.ok(!ids(await list({ view: "available" })).includes(vpn));
  assert.ok(
    ids(await list({ view: "human", assignee: "human", origin: "unplanned" })).includes(vpn),
  );
  await close(vpn);
  const current = z
    .object({ assignment: z.object({ id: z.string() }) })
    .parse(await call({ command: "claim", id: build, assignee: "worker-two", by: "worker-two" }));
  assert.equal(
    z.object({ released: z.boolean() }).parse(
      await call({
        command: "release",
        id: build,
        assignmentId: claim.assignment.id,
        reason: "Delayed old observation",
        by: "liveness",
      }),
    ).released,
    false,
  );
  assert.equal(task.parse((await show(build)).item).assignment?.id, current.assignment.id);
  await failure(
    { command: "claim", id: build, assignee: "worker-three", by: "worker-three" },
    /already assigned/iu,
  );
  const buildHistory = await show(build, true);
  assert.equal(buildHistory.history?.assignments.length, 2);
  assert.equal(buildHistory.prerequisites[0]?.id, vpn);
  evidence.push(
    "assigned-and-waiting awareness, AFK eligibility, persistent HITL impediment, fenced ownership generations",
  );

  // References do not change context. Raw graph operations cannot bypass the public invariants.
  const elsewhere = await create("Other context", { kind: "group" });
  await call({ command: "link", from: elsewhere, to: x, relation: "references" });
  assert.deepEqual(
    (await show(x)).context.map(({ id }) => id),
    [scope, trials],
  );
  await failure({ command: "link", from: vpn, to: build, relation: "depends-on" }, /Cycle/iu);
  for (const [command, input] of [
    ["update", { id: x, attributes: { [workAttributes.description]: "forged" } }],
    ["set-attributes", { id: x, attributes: { [workAttributes.criteria]: [] } }],
    ["burn", { ids: [x] }],
    ["archive", { id: x, keys: [workAttributes.description] }],
  ] as const)
    assert.ok(
      z.string().parse(await host.bl(workspace, "node", { command, ...input }, false)).length > 0,
    );
  assert.ok(
    z
      .string()
      .parse(
        await host.bl(
          workspace,
          "edge",
          { command: "add", from: elsewhere, to: x, relation: "parent-of" },
          false,
        ),
      ).length > 0,
  );
  evidence.push(
    "single contextual home, non-contextual references, cycles and generic mutation guards",
  );

  // Defaults, urgency independent of origin, full findings only on detail, explicit pagination.
  const defaultTask = task.parse((await show(await create("Default policy"))).item);
  assert.deepEqual(
    [defaultTask.audience, defaultTask.origin, defaultTask.priority],
    ["AFK", "planned", "P2"],
  );
  const planned = await create("Immediate planned handoff", {
    purpose: "exploration",
    audience: "HITL",
    assignee: "human",
    priority: "P0",
  });
  const interruption = await create("Low urgency interruption", {
    audience: "HITL",
    assignee: "human",
    origin: "unplanned",
    priority: "P4",
  });
  const raw = z
    .object({ attributes: attributesSchema })
    .parse(await host.bl(workspace, "node", { command: "show", id: planned }));
  assert.equal(raw.attributes[workAttributes.kind], "task");
  assert.equal(raw.attributes[workAttributes.priority], "P0");
  assert.ok(Array.isArray(raw.attributes[workAttributes.assignments]));
  const urgent = z.object({ nodes: z.array(identifier) }).parse(
    await host.bl(workspace, "node", {
      command: "list",
      where: q.eq(q.attr(workAttributes.priority), "P0"),
    }),
  );
  assert.ok(urgent.nodes.some(({ id }) => id === planned));
  evidence.push("native Work attributes and queryable task facts");

  // Complexity, scale and precedent: optional, no default, clearable, filterable, tasks only.
  // Exercised through JSON input and through real command-line arguments, which parse differently.
  const attributesOf = async (id: string) =>
    z
      .object({ attributes: attributesSchema })
      .parse(await host.bl(workspace, "node", { command: "show", id })).attributes;
  const assessmentKeys = [
    workAttributes.complexity,
    workAttributes.scale,
    workAttributes.precedent,
  ];
  const precedentOf = async (id: string) => task.parse((await show(id)).item).precedent;
  const cliFailure = async (args: string[], match: RegExp) => {
    assert.match(z.string().parse(await cli(args, false)), match);
  };

  const unassessed = task.parse((await show(await create("Unassessed"))).item);
  assert.deepEqual(
    [unassessed.complexity, unassessed.scale, unassessed.precedent],
    [null, null, null],
  );
  const jsonId = await create("Assessed by JSON", {
    complexity: "high",
    scale: "small",
    precedent: ["extensions/work/src/store.ts:90", "/vendor/lib/queue.ts"],
  });
  const argvId = identifier.parse(
    await cli([
      "work",
      "create",
      "Assessed by argv",
      "--purpose",
      "exploration",
      "--complexity",
      "medium",
      "--scale",
      "large",
      "--precedent",
      "a.ts:1",
      "--precedent",
      "b.ts",
    ]),
  ).id;
  const noneId = identifier.parse(
    await cli(["work", "create", "Looked, none", "--purpose", "exploration", "--no-precedent"]),
  ).id;
  const jsonAssessment = task.parse((await show(jsonId)).item);
  assert.deepEqual(
    [
      jsonAssessment.purpose,
      jsonAssessment.created.by,
      jsonAssessment.complexity,
      jsonAssessment.scale,
      jsonAssessment.precedent,
    ],
    [
      "implementation",
      "smoke",
      "high",
      "small",
      ["extensions/work/src/store.ts:90", "/vendor/lib/queue.ts"],
    ],
  );
  const argvAssessment = task.parse((await show(argvId)).item);
  assert.deepEqual(
    [
      argvAssessment.purpose,
      argvAssessment.created.by,
      argvAssessment.complexity,
      argvAssessment.scale,
      argvAssessment.precedent,
    ],
    ["exploration", "fixture", "medium", "large", ["a.ts:1", "b.ts"]],
  );
  assert.deepEqual(await precedentOf(noneId), []);

  // Lists carry a count, never the paths; unassessed is absent and "none found" is 0.
  const rows = new Map(
    page
      .parse(await cli(["work", "list", "--search", "assessed"]))
      .items.concat(page.parse(await cli(["work", "list", "--search", "Looked"])).items)
      .map((row) => [row.id, row]),
  );
  assert.equal(rows.get(jsonId)?.precedentCount, 2);
  assert.equal(rows.get(argvId)?.precedentCount, 2);
  assert.equal(rows.get(noneId)?.precedentCount, 0);
  const bareRow = (await list({ search: "Unassessed" })).items[0];
  assert.ok(bareRow !== undefined && !("complexity" in bareRow) && !("precedentCount" in bareRow));
  const treeJson = JSON.stringify(await cli(["work", "tree", "--format", "json"]));
  assert.ok(treeJson.includes('"precedentCount":2') && !treeJson.includes("queue.ts"));

  // Clear through argv, then read what is actually stored.
  await cli(["work", "update", jsonId, "--clear", "complexity", "--clear", "precedent"]);
  const cleared = task.parse((await show(jsonId)).item);
  assert.deepEqual([cleared.complexity, cleared.scale, cleared.precedent], [null, "small", null]);
  const stored = await attributesOf(jsonId);
  assert.ok(!(workAttributes.complexity in stored) && !(workAttributes.precedent in stored));
  assert.equal(stored[workAttributes.scale], "small");
  const clearedRow = (await list({ search: "Assessed by JSON" })).items[0];
  assert.ok(clearedRow !== undefined && !("precedentCount" in clearedRow));
  await cli(["work", "update", argvId, "--clear", "scale", "--clear", "complexity"]);
  const storedArgv = await attributesOf(argvId);
  assert.deepEqual(
    assessmentKeys.map((key) => key in storedArgv),
    [false, false, true],
  );
  assert.equal((await list({ search: "Assessed by argv" })).items[0]?.precedentCount, 2);

  // Update through both routes; precedent replaces, [] and --no-precedent mean "looked, none".
  await call({ command: "update", id: argvId, complexity: "low", precedent: ["a.ts"] });
  assert.deepEqual(await precedentOf(argvId), ["a.ts"]);
  await call({ command: "update", id: argvId, precedent: [] });
  assert.deepEqual(await precedentOf(argvId), []);
  await cli(["work", "update", argvId, "--precedent", "x.ts", "--precedent", "y.ts:3"]);
  assert.deepEqual(await precedentOf(argvId), ["x.ts", "y.ts:3"]);
  await cli(["work", "update", argvId, "--no-precedent"]);
  assert.deepEqual(await precedentOf(argvId), []);

  // A mistyped flag must not become a path, and must not clobber what was stored.
  await cli(["work", "update", argvId, "--precedent", "keep.ts"]);
  await cliFailure(
    ["work", "update", argvId, "--precedent", "--no-precedent"],
    /cannot start with.*write \.\/--name/su,
  );
  assert.deepEqual(await precedentOf(argvId), ["keep.ts"]);
  await cli(["work", "update", argvId, "--precedent", "./--odd-name"]);
  assert.deepEqual(await precedentOf(argvId), ["./--odd-name"]);

  await failure({ command: "update", id: argvId, complexity: "huge" }, /low.*medium.*high/su);
  await failure({ command: "update", id: argvId, scale: "tiny" }, /small.*medium.*large/su);
  await failure({ command: "update", id: argvId, precedent: ["a", "a"] }, /unique/iu);
  await failure({ command: "update", id: argvId, precedent: ["  "] }, /too small|empty|>=1/iu);
  await failure({ command: "update", id: argvId, precedent: ["-x"] }, /cannot start with/iu);
  await failure({ command: "update", id: argvId, clear: [] }, /clear/iu);
  await failure(
    { command: "update", id: argvId, scale: "large", clear: ["scale"] },
    /set and clear/iu,
  );
  await failure(
    { command: "create", kind: "group", title: "Group", complexity: "low" },
    /complexity/iu,
  );
  await failure({ command: "update", id: scope, scale: "large" }, /Only tasks/iu);

  // Filters work through argv and include closed work with --state all.
  await close(jsonId);
  const closedHigh = await create("Closed high", { complexity: "high" });
  await close(closedHigh);
  assert.ok(!ids(await list({ complexity: "high" })).includes(closedHigh));
  const highAll = ids(
    page.parse(await cli(["work", "list", "--complexity", "high", "--state", "all"])),
  );
  assert.ok(highAll.includes(closedHigh) && !highAll.includes(jsonId) && !highAll.includes(scope));
  const smallAll = ids(
    page.parse(await cli(["work", "list", "--scale", "small", "--state", "all"])),
  );
  assert.ok(smallAll.includes(jsonId) && !smallAll.includes(closedHigh));
  const stillBare = await attributesOf(unassessed.id);
  assert.ok(!assessmentKeys.some((key) => key in stillBare));
  evidence.push(
    "complexity, scale and precedent: set, list counts, clear in storage, filter, refuse, absent when unset, via JSON and argv",
  );

  const humanQueue = ids(await list({ view: "human", assignee: "human" }));
  assert.ok(humanQueue.indexOf(planned) < humanQueue.indexOf(interruption));
  const longFindings = Array.from({ length: 576 }, () =>
    "Durable findings and supporting evidence. ".repeat(3),
  ).join("\n");
  await call({ command: "update", id: planned, findings: longFindings });
  const compact = await call({ command: "list", limit: 1 });
  const first = page.parse(compact);
  assert.ok(first.nextOffset !== null);
  assert.ok(JSON.stringify(compact).length < longFindings.length / 10);
  const leanDetail = await cli(["work", "show", planned]);
  const compactDetail = z
    .object({
      item: z.object({
        id: z.string(),
        description: z.never().optional(),
        findings: z.never().optional(),
        acceptanceCriteria: z.never().optional(),
      }),
      counts: z.object({ findingLines: z.literal(576) }),
      context: z.never().optional(),
      history: z.never().optional(),
    })
    .parse(leanDetail);
  assert.equal(compactDetail.item.id, planned);
  assert.ok(Buffer.byteLength(JSON.stringify(leanDetail)) < 1024);
  assert.equal(task.parse((await show(planned)).item).findings, longFindings);
  const collected: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const result = await list({ state: "all", limit: 3, offset });
    collected.push(...ids(result));
    offset = result.nextOffset;
  }
  assert.equal(new Set(collected).size, (await list({ state: "all" })).total);
  evidence.push(
    "AFK/planned/P2 defaults, independent urgency, compact lists, expandable findings and complete pagination",
  );

  // Exact value assignment differs from merge patches through the packaged CLI.
  const plain = identifier.parse(
    await host.bl(workspace, "node", {
      command: "add",
      title: "Attribute semantics",
      attributes: { document: { obsolete: true, nested: { old: true } }, unrelated: "retained" },
    }),
  ).id;
  const values = {
    document: { nested: { answer: null }, array: [null, { value: null }] },
    nullable: null,
  };
  await cli([
    "node",
    "set-attributes",
    plain,
    "--attributes",
    JSON.stringify(values),
    "--expected-revision",
    "1",
  ]);
  const attributes = async () =>
    z
      .object({ attributes: attributesSchema })
      .parse(await host.bl(workspace, "node", { command: "show", id: plain })).attributes;
  assert.deepEqual(await attributes(), { ...values, unrelated: "retained" });
  assert.match(
    z
      .string()
      .parse(
        await cli(
          ["node", "set-attributes", plain, "--attributes", "{}", "--expected-revision", "1"],
          false,
        ),
      ),
    /Stale/iu,
  );
  await cli([
    "node",
    "update",
    plain,
    "--attributes",
    '{"document":{"nested":{"answer":null,"added":true}}}',
  ]);
  assert.deepEqual((await attributes())["document"], {
    nested: { added: true },
    array: [null, { value: null }],
  });
  evidence.push(
    "exact attribute setter preserves nulls and replaces documents; merge patches remain distinct and stale writes fail",
  );

  await host.botlake(["lake", "restart", "--workspace", workspace]);
  assert.equal((await attributes())["nullable"], null);
  assert.equal(task.parse((await show(build)).item).assignment?.id, current.assignment.id);
  assert.equal((await show(x, true)).history?.criteria[0]?.changes.length, 5);
  assert.equal(task.parse((await show(planned)).item).findings, longFindings);
  evidence.push(
    "restart preserves task facts, criterion history, relationships and current assignment",
  );
  console.log(JSON.stringify({ ok: true, evidence }, null, 2));
} finally {
  await host.close();
}

import { test, expect } from "bun:test";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { dependencyAttributes } from "@botlake/core";
import { agentAttributes } from "@botlake/extension-agents";
import { z } from "zod";

import { system } from "./fixtures/system.ts";

type Host = Awaited<ReturnType<typeof system>>;

const identifier = z.object({ id: z.string() });
const owner = z.object({ lakeId: z.uuid() });
const address = z.object({ lakeId: z.uuid(), workspace: z.string(), nodeId: z.string() });
const gateStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), round: z.number() }),
  z.looseObject({ status: z.literal("cleared"), message: z.string() }),
]);
const observed = address.extend({
  iced: z.boolean().optional(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  gate: z.object({ probe: z.string(), status: z.unknown() }).nullable(),
});
const diagnosis = z.object({
  root: address,
  complete: z.boolean(),
  examined: z.object({ lakes: z.number(), nodes: z.number(), edges: z.number() }),
  cycles: z.array(z.object({ path: z.array(observed), members: z.array(observed) })),
  unavailable: z.array(z.object({ node: address, code: z.string(), reason: z.string() })),
  blockers: z.array(observed),
  limits: z.array(z.enum(["lakes", "nodes", "edges"])),
});
const dependencyPage = z.strictObject({
  lakeId: z.uuid(),
  workspace: z.string(),
  node: z.strictObject({
    id: z.string(),
    title: z.string(),
    state: z.enum(["open", "closed"]),
    iced: z.boolean().optional(),
    gate: z.object({ probe: z.string(), status: z.unknown() }).nullable(),
  }),
  prerequisites: z.strictObject({
    items: z.array(address.strict()),
    total: z.number(),
    nextOffset: z.number().nullable(),
  }),
});
const workProjectionModule = `import { references } from "@botlake/extension-references";
import { workReferenceProjections } from "@botlake/extension-work";
export default references({ projections: workReferenceProjections });`;

test("Work imports remote link endpoints, validates their source kind and unlinks by retained local ID during an outage", async () => {
  await using host = await lakes();
  const source = await board(host, "link-source");
  const consumer = await board(host, "link-consumer");
  for (const workspace of [source, consumer])
    await host.botlake(["lake", "start", "--workspace", workspace]);
  const remote = await task(host, source, "Publish contract");
  const local = await task(host, consumer, "Consume contract");
  const unrelated = identifier.parse(
    await host.bl(source, "node", { command: "add", title: "Non-work artifact", state: "closed" }),
  );
  const link = { from: local, to: remote, toWorkspace: source, relation: "depends-on" };
  expect(
    await failureCode(host, consumer, "work", { command: "link", ...link, to: unrelated.id }),
  ).toBe("reference-kind");
  const imported = z
    .object({ to: z.string(), linked: z.literal(true), reference: address })
    .parse(await host.bl(consumer, "work", { command: "link", ...link }));
  expect(imported.to).not.toBe(remote);
  expect(imported.reference).toMatchObject({ workspace: source, nodeId: remote });
  expect(await host.bl(consumer, "work", { command: "show", id: local })).toMatchObject({
    ready: false,
    prerequisites: [{ id: imported.to, kind: "reference" }],
  });
  expect(await host.bl(consumer, "work", { command: "unlink", ...link })).toMatchObject({
    to: imported.to,
    linked: false,
  });
  expect(await ready(host, consumer, local)).toBe(true);
  expect(await host.bl(consumer, "work", { command: "link", ...link })).toMatchObject({
    to: imported.to,
    linked: true,
  });
  await host.botlake(["lake", "stop", "--workspace", source]);
  expect(
    await host.cli([
      "--workspace",
      consumer,
      "work",
      "unlink",
      local,
      imported.to,
      "--relation",
      "depends-on",
    ]),
  ).toMatchObject({ to: imported.to, linked: false });
  expect(await ready(host, consumer, local)).toBe(true);
  expect(await host.bl(consumer, "node", { command: "show", id: imported.to })).toMatchObject({
    reference: { nodeId: remote },
  });

  const localOnly = await host.workspace("local-only", [
    "@botlake/extension-identity",
    "@botlake/extension-work",
  ]);
  await host.botlake(["lake", "start", "--workspace", localOnly]);
  const unconfigured = await task(host, localOnly, "Local work");
  expect(
    await failureCode(host, localOnly, "work", { command: "link", ...link, from: unconfigured }),
  ).toBe("reference-library");
}, 60000);

test("a coordinator waits on remote gates and diagnoses their live status", async () => {
  await using host = await lakes();
  const frontend = await board(host, "gate-frontend");
  const backend = await board(host, "gate-backend");
  const coordinator = await board(host, "gate-coordinator");
  for (const workspace of [frontend, backend, coordinator])
    await host.botlake(["lake", "start", "--workspace", workspace]);

  const frontendGate = identifier.parse(
    await host.bl(frontend, "work-gate-fixture", { command: "create", title: "FE main CI green" }),
  );
  const backendGate = identifier.parse(
    await host.bl(backend, "work-gate-fixture", { command: "create", title: "BE main CI green" }),
  );
  const release = await task(host, coordinator, "Release");
  const importedGates = new Map<string, string>();
  for (const [workspace, gate] of [
    [frontend, frontendGate],
    [backend, backendGate],
  ] as const) {
    const link = z
      .object({ to: z.string() })
      .parse(
        await host.cli([
          "--workspace",
          coordinator,
          "work",
          "link",
          release,
          gate.id,
          "--to-workspace",
          workspace,
          "--relation",
          "depends-on",
        ]),
      );
    importedGates.set(workspace, link.to);
  }

  expect(await ready(host, coordinator, release)).toBe(false);
  const pending = await diagnose(host, coordinator, release);
  expect(pending.blockers.map(({ title }) => title).toSorted()).toEqual([
    "BE main CI green",
    "FE main CI green",
  ]);
  for (const blocker of pending.blockers)
    expect(gateStatus.parse(blocker.gate?.status)).toMatchObject({ status: "pending" });

  await host.bl(frontend, "work-gate-fixture", { command: "clear", id: frontendGate.id });
  await host.bl(coordinator, "reference-fixture", {
    command: "refresh",
    id: importedGates.get(frontend),
  });
  expect(await ready(host, coordinator, release)).toBe(false);
  const partlyCleared = await diagnose(host, coordinator, release);
  expect(partlyCleared.blockers).toHaveLength(1);
  expect(partlyCleared.blockers[0]).toMatchObject({ title: "BE main CI green" });

  await host.bl(backend, "work-gate-fixture", { command: "clear", id: backendGate.id });
  await host.bl(coordinator, "reference-fixture", {
    command: "refresh",
    id: importedGates.get(backend),
  });
  expect(await ready(host, coordinator, release)).toBe(true);
  expect((await diagnose(host, coordinator, release)).blockers).toEqual([]);
}, 60000);

test("packaged Work diagnoses live cross-lake cycles and reports bounded, offline and replaced-owner branches explicitly", async () => {
  await using host = await lakes();
  const first = await board(host, "diagnostic-first");
  const second = await board(host, "diagnostic-second");
  await host.botlake(["lake", "start", "--workspace", first]);
  await host.botlake(["lake", "start", "--workspace", second]);
  const firstOwner = owner.parse(await host.bl(first, "references", { command: "source" }));
  const secondOwner = owner.parse(await host.bl(second, "references", { command: "source" }));
  const firstTask = await task(host, first, "Implement API");
  const secondTask = await task(host, second, "Implement UI");
  const observedSecond = z
    .object({ to: z.string(), reference: address })
    .parse(
      await host.cli([
        "--workspace",
        first,
        "work",
        "link",
        firstTask,
        secondTask,
        "--to-workspace",
        second,
        "--relation",
        "depends-on",
      ]),
    );
  expect(observedSecond.reference).toEqual({
    lakeId: secondOwner.lakeId,
    workspace: second,
    nodeId: secondTask,
  });
  await host.bl(second, "work", {
    command: "link",
    from: secondTask,
    to: firstTask,
    toWorkspace: first,
    relation: "depends-on",
  });

  await host.bl(second, "work", { command: "icebox", id: secondTask });
  const result = await diagnose(host, first, firstTask);
  expect(result).toMatchObject({
    complete: true,
    examined: { lakes: 2, nodes: 2, edges: 2 },
    unavailable: [],
    limits: [],
  });
  expect(result.root).toEqual({ lakeId: firstOwner.lakeId, workspace: first, nodeId: firstTask });
  expect(result.cycles).toHaveLength(1);
  const cycle = result.cycles[0];
  if (cycle === undefined) throw new Error("Expected cross-lake cycle");
  expect(cycle.path).toHaveLength(3);
  expect(cycle.path[0]).toEqual(cycle.path.at(-1));
  // Each observation carries its owner's Icebox value.
  expect(Object.fromEntries(cycle.members.map((node) => [node.nodeId, node.iced]))).toEqual({
    [firstTask]: false,
    [secondTask]: true,
  });
  expect(new Set(cycle.members.map((node) => `${node.lakeId}:${node.nodeId}`))).toEqual(
    new Set([`${firstOwner.lakeId}:${firstTask}`, `${secondOwner.lakeId}:${secondTask}`]),
  );
  for (const [workspace, id] of [
    [first, firstTask],
    [second, secondTask],
  ] as const)
    expect(await ready(host, workspace, id)).toBe(false);

  for (const [bounds, limit] of [
    [{ maxNodes: 1 }, "nodes"],
    [{ maxLakes: 1 }, "lakes"],
    [{ maxEdges: 1 }, "edges"],
  ] as const) {
    const partial = await diagnose(host, first, firstTask, bounds);
    expect(partial.complete).toBe(false);
    expect(partial.cycles).toEqual([]);
    expect(partial.limits).toContain(limit);
  }

  await host.botlake(["lake", "stop", "--workspace", second]);
  const disconnected = await diagnose(host, first, firstTask);
  expect(disconnected.complete).toBe(false);
  expect(disconnected.cycles).toEqual([]);
  expect(disconnected.unavailable).toHaveLength(1);
  expect(disconnected.unavailable[0]).toMatchObject({
    node: { lakeId: secondOwner.lakeId, workspace: second, nodeId: secondTask },
    code: "botlake",
  });
  expect(disconnected.unavailable[0]?.reason).toContain("unknown workspace");
  await host.botlake(["lake", "start", "--workspace", second]);
  await host.bl(first, "reference-fixture", { command: "refresh", id: observedSecond.to });
  expect((await diagnose(host, first, firstTask)).complete).toBe(true);

  await host.botlake(["lake", "stop", "--workspace", second]);
  for (const suffix of ["", "-wal", "-shm"])
    await rm(join(second, `.botlake/world.db${suffix}`), { force: true });
  await host.botlake(["lake", "start", "--workspace", second]);
  const replacement = owner.parse(await host.bl(second, "references", { command: "source" }));
  expect(replacement.lakeId).not.toBe(secondOwner.lakeId);
  const replaced = await diagnose(host, first, firstTask);
  expect(replaced.complete).toBe(false);
  expect(replaced.cycles).toEqual([]);
  expect(replaced.unavailable[0]).toMatchObject({
    node: { lakeId: secondOwner.lakeId, nodeId: secondTask },
    code: "source-mismatch",
  });
  expect(replaced.unavailable[0]?.reason).toContain(replacement.lakeId);
}, 60000);

test("packaged Work prerequisite frontiers page a large fan-out without copying briefs and complete a bounded acyclic traversal", async () => {
  await using host = await lakes();
  const workspace = await board(host, "diagnostic-pages");
  await host.botlake(["lake", "start", "--workspace", workspace]);
  const source = owner.parse(await host.bl(workspace, "references", { command: "source" }));
  const privateBrief = "private-brief-and-findings-".repeat(2500);
  const prerequisites: string[] = [];
  for (let index = 0; index < 105; index++)
    prerequisites.push(
      await task(
        host,
        workspace,
        `Prerequisite ${index}`,
        index === 0
          ? { purpose: "exploration", description: privateBrief, findings: privateBrief }
          : {},
      ),
    );
  const root = await task(host, workspace, "Large fan-out", {
    description: privateBrief,
    prerequisites,
  });
  const detail = z.object({
    prerequisites: z.array(identifier),
    nextOffset: z.number().nullable(),
    counts: z.object({ prerequisites: z.number() }),
  });
  const firstDetail = detail.parse(
    await host.cli(["--workspace", workspace, "work", "show", root]),
  );
  expect(firstDetail.counts.prerequisites).toBe(105);
  expect(firstDetail.nextOffset).toBe(20);
  const lastDetail = detail.parse(
    await host.bl(workspace, "work", {
      command: "show",
      id: root,
      limit: 100,
      offset: firstDetail.nextOffset,
    }),
  );
  expect(lastDetail.nextOffset).toBeNull();
  expect(
    new Set([...firstDetail.prerequisites, ...lastDetail.prerequisites].map(({ id }) => id)),
  ).toEqual(new Set(prerequisites));
  const raw = await host.bl(workspace, "work", { command: "dependencies", id: root });
  const first = dependencyPage.parse(raw);
  expect(first).toMatchObject({
    lakeId: source.lakeId,
    workspace,
    node: { id: root, title: "Large fan-out", state: "open" },
    prerequisites: { total: 105, nextOffset: 20 },
  });
  expect(first.prerequisites.items).toHaveLength(20);
  expect(JSON.stringify(raw)).not.toContain("private-brief-and-findings-");
  expect(JSON.stringify(raw)).not.toContain("description");
  expect(JSON.stringify(raw)).not.toContain("notes");
  expect(JSON.stringify(raw)).not.toContain("attributes");
  expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(Buffer.byteLength(privateBrief));

  const found = new Set<string>();
  let offset: number | null = 0;
  while (offset !== null) {
    const page = dependencyPage.parse(
      await host.bl(workspace, "work", { command: "dependencies", id: root, limit: 17, offset }),
    );
    expect(page.prerequisites.total).toBe(105);
    for (const item of page.prerequisites.items) {
      expect(item.lakeId).toBe(source.lakeId);
      expect(item.workspace).toBe(workspace);
      found.add(item.nodeId);
    }
    offset = page.prerequisites.nextOffset;
  }
  expect(found).toEqual(new Set(prerequisites));
  expect(
    dependencyPage.parse(
      await host.bl(workspace, "work", { command: "dependencies", id: root, offset: 1000 }),
    ).prerequisites,
  ).toEqual({ items: [], total: 105, nextOffset: null });
  expect(
    await diagnose(host, workspace, root, { maxLakes: 1, maxNodes: 106, maxEdges: 105 }),
  ).toMatchObject({
    complete: true,
    examined: { lakes: 1, nodes: 106, edges: 105 },
    cycles: [],
    unavailable: [],
    limits: [],
  });
}, 60000);

test("Work projection constraints keep generic readiness and queued agent admission aligned when source classification is removed and restored", async () => {
  await using host = await lakes();
  const source = await board(host, "projection-owner");
  const consumer = await board(host, "projection-agent", ["./flags.ts", "./providers.ts"]);
  const marker = join(consumer, "launched.txt");
  const child = join(consumer, "worker.ts");
  await Bun.write(
    join(consumer, "flags.ts"),
    `import { agentFlags } from "@botlake/extension-agents";
import { configureFlags } from "@botlake/extension-flags";
export default configureFlags([[agentFlags.codex, true]]);`,
  );
  await Bun.write(
    child,
    `await Bun.write(${JSON.stringify(marker)}, "admitted");
console.log(JSON.stringify({type:"thread.started",thread_id:"projection-fixture-session"}));
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"done"}}));
console.log(JSON.stringify({type:"turn.completed"}));`,
  );
  await Bun.write(
    join(consumer, "providers.ts"),
    `import { agents, builtinProviders, agentFlags } from "@botlake/extension-agents";
const base=builtinProviders.codex({flag:agentFlags.codex});
export default agents({providers:[{...base,prepare(){return {command:["bun",${JSON.stringify(child)}],stdin:"",env:{}};}}],aliases:{worker:{provider:"codex"}}});`,
  );
  await host.botlake(["lake", "start", "--workspace", source]);
  await host.botlake(["lake", "start", "--workspace", consumer]);
  const remote = await task(host, source, "Completed source work");
  await host.bl(source, "work", { command: "close", id: remote });
  const target = await task(host, consumer, "Target task");
  const imported = z.object({ to: z.string() }).parse(
    await host.bl(consumer, "work", {
      command: "link",
      from: target,
      to: remote,
      toWorkspace: source,
      relation: "depends-on",
    }),
  ).to;
  const linked = await task(host, consumer, "Explicit link");
  const link = { from: linked, to: imported, relation: "depends-on" };
  for (const attributes of [
    {},
    { [dependencyAttributes.referenceKinds]: ["work/task"] },
    { [dependencyAttributes.referenceKinds]: ["work/task", "work/group", "agent/run"] },
  ])
    expect(await failureCode(host, consumer, "edge", { command: "add", ...link, attributes })).toBe(
      "work-links",
    );
  expect(
    await failureCode(host, consumer, "edge", {
      command: "add",
      ...link,
      attributes: { [dependencyAttributes.referenceKinds]: "work/task" },
    }),
  ).toBe("dependency-reference-kinds");
  await host.bl(consumer, "edge", {
    command: "add",
    ...link,
    attributes: {
      [dependencyAttributes.referenceKinds]: ["work/task", "work/group", "work/gate"],
    },
  });
  await host.bl(consumer, "work", { command: "unlink", ...link });
  await host.bl(consumer, "work", { command: "link", ...link });
  for (const id of [target, linked]) {
    const edges = z
      .object({ edges: z.array(z.object({ attributes: z.record(z.string(), z.json()) })) })
      .parse(
        await host.bl(consumer, "edge", {
          command: "list",
          id,
          relation: "depends-on",
          lean: false,
        }),
      );
    expect(edges.edges).toHaveLength(1);
    expect(edges.edges[0]?.attributes[dependencyAttributes.referenceKinds]).toEqual([
      "work/task",
      "work/group",
      "work/gate",
    ]);
  }
  const localPrerequisite = await task(host, consumer, "Local prerequisite");
  const localDependent = await task(host, consumer, "Local dependent");
  await host.bl(consumer, "edge", {
    command: "add",
    from: localDependent,
    to: localPrerequisite,
    relation: "depends-on",
  });
  const queued = async () =>
    z
      .object({ nodes: z.array(identifier) })
      .parse(await host.bl(consumer, "node", { command: "ready", query: "work-items", limit: 100 }))
      .nodes.some((node) => node.id === target);
  const runAttributes = async (id: string) =>
    z
      .object({ attributes: z.record(z.string(), z.json()) })
      .parse(await host.bl(consumer, "node", { command: "show", id })).attributes;

  await Bun.write(
    join(source, "references.ts"),
    `import { references } from "@botlake/extension-references"; export default references();`,
  );
  await host.botlake(["lake", "restart", "--workspace", source]);
  expect(
    await host.bl(consumer, "reference-fixture", { command: "refresh", id: imported }),
  ).toMatchObject({ state: "closed", reference: { kind: null, status: "current" } });
  expect(await ready(host, consumer, target)).toBe(false);
  expect(await queued()).toBe(false);
  const run = identifier.parse(
    await host.bl(consumer, "agent", {
      command: "start",
      seat: "worker",
      cwd: consumer,
      target,
      prompt: "Write the admission marker",
    }),
  );
  await host.bl(consumer, "agent", { command: "reconcile" });
  const pending = await runAttributes(run.id);
  expect(pending[agentAttributes.lifecycle]).toBe("pending");
  expect(pending[agentAttributes.attempt]).toBe(0);
  expect(await Bun.file(marker).exists()).toBe(false);

  await Bun.write(join(source, "references.ts"), workProjectionModule);
  await host.botlake(["lake", "restart", "--workspace", source]);
  expect(
    await host.bl(consumer, "reference-fixture", { command: "refresh", id: imported }),
  ).toMatchObject({ state: "closed", reference: { kind: "work/task", status: "current" } });
  expect(await ready(host, consumer, target)).toBe(true);
  expect(await queued()).toBe(true);
  await host.bl(consumer, "agent", { command: "reconcile" });
  expect(
    await host.bl(consumer, "await", {
      query: "agent-run-settled",
      params: { runId: run.id },
      minCount: 1,
      timeoutSecs: 10,
    }),
  ).toMatchObject({ reason: "satisfied" });
  const completed = await runAttributes(run.id);
  expect(completed[agentAttributes.lifecycle]).toBe("completed");
  expect(completed[agentAttributes.attempt]).toBe(1);
  expect(await Bun.file(marker).text()).toBe("admitted");
}, 60000);

// -- Private helpers --

async function lakes() {
  const host = await system();
  return Object.assign(host, { [Symbol.asyncDispose]: () => host.close() });
}

async function task(
  host: Host,
  workspace: string,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<string> {
  const input = { command: "create", purpose: "implementation", title, ...fields };
  return identifier.parse(await host.bl(workspace, "work", input)).id;
}

async function ready(host: Host, workspace: string, id: string): Promise<boolean> {
  const detail = await host.bl(workspace, "work", { command: "show", id });
  return z.object({ ready: z.boolean() }).parse(detail).ready;
}

async function diagnose(
  host: Host,
  workspace: string,
  id: string,
  bounds: Partial<Record<"maxLakes" | "maxNodes" | "maxEdges", number>> = {},
) {
  return diagnosis.parse(await host.bl(workspace, "work", { command: "diagnose", id, ...bounds }));
}

async function board(host: Host, name: string, extra: string[] = []): Promise<string> {
  const workspace = await host.workspace(name, [
    "@botlake/extension-batteries",
    "@botlake/extension-identity",
    ...extra,
    "./work.ts",
    "./references.ts",
    "./reference-fixture.ts",
    "./work-gate-fixture.ts",
  ]);
  await Bun.write(join(workspace, "references.ts"), workProjectionModule);
  await Bun.write(
    join(workspace, "work.ts"),
    `import { work } from "@botlake/extension-work";
import references from "./references.ts";
export default work({references});`,
  );
  await Bun.write(
    join(workspace, "reference-fixture.ts"),
    `import {defineOp,jsonSchema} from "@botlake/core";
import {z} from "zod";
import references from "./references.ts";
export default {name:"reference-fixture",requires:[references.name],activate(ctx){
const refs=references.get(ctx);
ctx.register(defineOp({name:"reference-fixture",input:z.object({command:z.literal("refresh"),id:z.string()}),output:jsonSchema,
cli:{description:"Test-only library adapter"},async handler(input,_ctx,request){return jsonSchema.parse(await refs.refresh(input.id,request.signal));}}));}};`,
  );
  await Bun.write(
    join(workspace, "work-gate-fixture.ts"),
    `import {defineOp,jsonSchema} from "@botlake/core";
import {workStore} from "@botlake/extension-work";
import {z} from "zod";
import work from "./work.ts";
const input=z.discriminatedUnion("command",[
  z.object({command:z.literal("create"),title:z.string()}),
  z.object({command:z.literal("clear"),id:z.string()}),
]);
export default {name:"work-gate-fixture",requires:[work.name],activate(ctx){
ctx.register(defineOp({name:"work-gate-fixture",input,output:jsonSchema,cli:{description:"Test-only gate adapter"},handler(value){
const store=workStore(ctx);
if(value.command==="create") return store.gates.create({title:value.title,probe:"ci-green",params:{},policy:{everyMs:1000,maxAttempts:1,timeoutMs:1000},by:"fixture"});
return store.gates.apply(value.id,{type:"clear",at:new Date().toISOString(),by:"fixture",message:"CI passed"});
}}));}};`,
  );
  return realpath(workspace);
}

async function failureCode(
  host: Host,
  workspace: string,
  operation: string,
  input: unknown,
): Promise<string> {
  const output = await host.cli(
    ["--json", "--workspace", workspace, "--input", JSON.stringify(input), operation],
    false,
  );
  return z.object({ code: z.string() }).parse(JSON.parse(z.string().parse(output))).code;
}

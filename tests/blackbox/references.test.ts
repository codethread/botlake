import { test, expect } from "bun:test";
import { mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dependencyAttributes, ManualClock, Runtime, q } from "@botlake/core";
import { agentAttributes } from "@botlake/extension-agents";
import { batteries } from "@botlake/extension-batteries";
import { z } from "zod";

import { rejected } from "./assert.ts";
import {
  contractProjectionModule,
  referenceBoard as board,
  referenceFixtureModule,
} from "./fixtures/references.ts";
import { system } from "./fixtures/system.ts";

type Host = Awaited<ReturnType<typeof system>>;

const identifier = z.object({ id: z.string() });
const reference = z.object({
  lakeId: z.uuid(),
  workspace: z.string(),
  nodeId: z.string(),
  revision: z.number(),
  observedAt: z.number(),
  status: z.enum(["current", "stale", "missing"]),
  kind: z.string().nullable(),
});
const acknowledgement = z.strictObject({ id: z.string(), state: z.string(), reference });
const observedNode = z.object({
  id: z.string(),
  title: z.string(),
  state: z.string(),
  attributes: z.record(z.string(), z.json()),
  revision: z.number(),
  reference,
});
const summary = acknowledgement.extend({ title: z.string() });
const referencePage = z.object({
  nodes: z.array(summary),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const sourceInfo = z.object({
  lakeId: z.uuid(),
  workspace: z.string(),
  projections: z.array(z.string()),
});
const errorResponse = z.object({ type: z.literal("error"), code: z.string(), message: z.string() });
const readyNodes = z.object({ nodes: z.array(identifier) });

test("packaged references keep source facts read-only and gate readiness through disconnect, reconnect and source deletion", async () => {
  const host = await system();
  try {
    const owner = await board(host, "owner");
    const consumer = await board(host, "consumer");
    await host.botlake(["lake", "start", "--workspace", owner]);
    await host.botlake(["lake", "start", "--workspace", consumer]);
    const ownerInfo = sourceInfo.parse(await host.bl(owner, "references", { command: "source" }));
    const remote = identifier.parse(
      await host.bl(owner, "node", {
        command: "add",
        title: "Publish API contract",
        attributes: { contract: true, description: "Source-only implementation brief" },
      }),
    );
    const imported = acknowledgement.parse(
      await host.bl(consumer, "reference-fixture", {
        command: "add",
        workspace: owner,
        node: remote.id,
      }),
    );
    expect(imported.reference).toMatchObject({
      lakeId: ownerInfo.lakeId,
      workspace: owner,
      nodeId: remote.id,
      kind: "fixture/contract",
      status: "current",
    });
    expect(
      acknowledgement.parse(
        await host.bl(consumer, "reference-fixture", {
          command: "add",
          workspace: owner,
          node: remote.id,
        }),
      ).id,
    ).toBe(imported.id);
    const local = identifier.parse(
      await host.bl(consumer, "node", {
        command: "add",
        title: "Consume API contract",
      }),
    );
    await host.bl(consumer, "edge", {
      command: "add",
      from: local.id,
      to: imported.id,
      relation: "depends-on",
      attributes: { [dependencyAttributes.referenceKinds]: ["fixture/contract"] },
    });
    const isReady = async () =>
      readyNodes
        .parse(await host.bl(consumer, "node", { command: "ready" }))
        .nodes.some(({ id }) => id === local.id);
    expect(await isReady()).toBe(false);
    for (const input of [
      { command: "update", id: imported.id, state: "closed" },
      { command: "set-attributes", id: imported.id, attributes: { "agent/run": true } },
    ])
      expect((await failure(host, consumer, "node", input)).code).toBe("reference-read-only");
    const replacement = identifier.parse(
      await host.bl(consumer, "node", { command: "add", title: "Local replacement" }),
    );
    expect(
      (await failure(host, consumer, "node", { command: "burn", ids: [imported.id] })).code,
    ).toBe("reference-read-only");
    expect(
      (
        await failure(host, consumer, "batch", {
          refs: { imported: imported.id },
          burn: ["imported"],
        })
      ).code,
    ).toBe("reference-read-only");
    expect(
      (
        await failure(host, consumer, "node", {
          command: "supersede",
          id: imported.id,
          replacement: replacement.id,
        })
      ).code,
    ).toBe("reference-read-only");
    expect(
      (
        await failure(host, consumer, "node", {
          command: "supersede",
          id: replacement.id,
          replacement: imported.id,
        })
      ).code,
    ).toBe("reference-read-only");
    expect(
      (
        await failure(host, consumer, "batch", {
          refs: { observed: imported.id },
          nodes: [{ ref: "observed", title: "Forged" }],
        })
      ).code,
    ).toBe("reference-read-only");
    expect(
      observedNode.parse(await host.bl(consumer, "node", { command: "show", id: imported.id }))
        .attributes,
    ).toEqual({});

    await host.bl(owner, "node", { command: "update", id: remote.id, state: "closed" });
    await untilObserved(host, consumer, imported.id, "current", "closed");
    expect(await isReady()).toBe(true);
    await host.botlake(["lake", "stop", "--workspace", owner]);
    await untilObserved(host, consumer, imported.id, "stale", "closed");
    expect(await isReady()).toBe(false);
    await host.botlake(["lake", "start", "--workspace", owner]);
    await untilObserved(host, consumer, imported.id, "current", "closed");
    expect(sourceInfo.parse(await host.bl(owner, "references", { command: "source" })).lakeId).toBe(
      ownerInfo.lakeId,
    );
    expect(await isReady()).toBe(true);

    const artifact = identifier.parse(
      await host.bl(owner, "node", {
        command: "add",
        title: "Ephemeral source artifact",
        state: "closed",
      }),
    );
    const generic = acknowledgement.parse(
      await host.bl(consumer, "reference-fixture", {
        command: "add",
        workspace: owner,
        node: artifact.id,
      }),
    );
    expect(generic.reference.kind).toBeNull();
    await host.bl(consumer, "edge", {
      command: "add",
      from: local.id,
      to: generic.id,
      relation: "references",
    });
    await host.bl(owner, "node", { command: "burn", ids: [artifact.id] });
    const missing = acknowledgement.parse(
      await host.bl(consumer, "reference-fixture", { command: "refresh", id: generic.id }),
    );
    expect(missing.reference).toMatchObject({
      lakeId: ownerInfo.lakeId,
      nodeId: artifact.id,
      status: "missing",
    });
    expect(
      observedNode.parse(await host.bl(consumer, "node", { command: "show", id: generic.id }))
        .title,
    ).toBe("Ephemeral source artifact");
    expect(
      await host.bl(consumer, "reference-fixture", { command: "forget", id: generic.id }),
    ).toEqual({
      id: generic.id,
      forgotten: true,
    });
    expect((await failure(host, consumer, "node", { command: "show", id: generic.id })).code).toBe(
      "not-found",
    );
    expect(await host.bl(owner, "node", { command: "show", id: remote.id })).toMatchObject({
      state: "closed",
    });
  } finally {
    await host.close();
  }
}, 60000);

test("packaged reference pages exclude source payloads and durable owners survive relocation without accepting a replacement database", async () => {
  const host = await system();
  try {
    const owner = await board(host, "page-owner");
    const other = await board(host, "other-owner");
    const consumer = await board(host, "page-consumer");
    for (const workspace of [owner, other, consumer])
      await host.botlake(["lake", "start", "--workspace", workspace]);
    const ownerInfo = sourceInfo.parse(await host.bl(owner, "references", { command: "source" }));
    const otherInfo = sourceInfo.parse(await host.bl(other, "references", { command: "source" }));
    expect(otherInfo.lakeId).not.toBe(ownerInfo.lakeId);
    const longPrompt = "source-only-private-instructions-".repeat(2000);
    const imported: z.output<typeof acknowledgement>[] = [];
    const sourceIds: string[] = [];
    for (let index = 0; index < 45; index++) {
      const node = identifier.parse(
        await host.bl(owner, "node", {
          command: "add",
          title: `Source ${index}`,
          attributes: index === 0 ? { "agent/prompt": longPrompt } : {},
        }),
      );
      sourceIds.push(node.id);
      imported.push(
        acknowledgement.parse(
          await host.bl(consumer, "reference-fixture", {
            command: "add",
            workspace: owner,
            node: node.id,
          }),
        ),
      );
    }
    const first = imported[0];
    const second = imported[1];
    const firstSource = sourceIds[0];
    if (first === undefined || second === undefined || firstSource === undefined)
      throw new Error("Expected seeded source references");
    const foreign = identifier.parse(
      await host.bl(other, "node", { command: "add", title: "Other owner" }),
    );
    await host.bl(consumer, "reference-fixture", {
      command: "add",
      workspace: other,
      node: foreign.id,
    });
    expect(
      (
        await failure(host, consumer, "reference-fixture", {
          command: "add",
          workspace: other,
          node: firstSource,
        })
      ).code,
    ).toBe("reference-missing");
    const defaultPageRaw = await host.bl(consumer, "reference-fixture", { command: "list" });
    const defaultPage = referencePage.parse(defaultPageRaw);
    expect(defaultPage.nodes).toHaveLength(20);
    expect(defaultPage.total).toBe(46);
    expect(defaultPage.nextOffset).toBe(20);
    expect(JSON.stringify(defaultPageRaw)).not.toContain(longPrompt);
    expect(JSON.stringify(defaultPageRaw)).not.toContain("attributes");
    expect(Buffer.byteLength(JSON.stringify(defaultPageRaw))).toBeLessThan(
      Buffer.byteLength(longPrompt),
    );
    const found = new Set<string>();
    let offset: number | null = 0;
    while (offset !== null) {
      const page = referencePage.parse(
        await host.bl(consumer, "reference-fixture", {
          command: "list",
          lakeId: ownerInfo.lakeId,
          limit: 17,
          offset,
        }),
      );
      expect(page.total).toBe(45);
      for (const node of page.nodes) {
        expect(node.reference.lakeId).toBe(ownerInfo.lakeId);
        found.add(node.id);
      }
      offset = page.nextOffset;
    }
    expect(found.size).toBe(45);
    expect(
      referencePage.parse(
        await host.bl(consumer, "reference-fixture", {
          command: "list",
          lakeId: ownerInfo.lakeId,
          offset: 1000,
        }),
      ),
    ).toMatchObject({ nodes: [], total: 45, nextOffset: null });
    const snapshot = await host.bl(owner, "references", {
      command: "snapshot",
      ids: [firstSource],
    });
    expect(JSON.stringify(snapshot)).not.toContain(longPrompt);
    expect(JSON.stringify(snapshot)).not.toContain("attributes");
    expect(
      await host.bl(consumer, "references", { command: "snapshot", ids: [first.id] }),
    ).toMatchObject({ nodes: [], missing: [first.id] });
    const status = z
      .object({
        sources: z.array(z.object({ lakeId: z.uuid(), state: z.string() })),
        total: z.number(),
        nextOffset: z.number().nullable(),
      })
      .parse(
        await host.bl(consumer, "reference-fixture", {
          command: "status",
          lakeId: ownerInfo.lakeId,
          limit: 1,
        }),
      );
    expect(status).toMatchObject({
      sources: [{ lakeId: ownerInfo.lakeId, state: "live" }],
      total: 1,
      nextOffset: null,
    });

    await host.botlake(["lake", "stop", "--workspace", owner]);
    const relocated = join(host.dir, "relocated-owner");
    await rename(owner, relocated);
    const newRoute = await realpath(relocated);
    await host.botlake(["lake", "start", "--workspace", newRoute]);
    expect(
      sourceInfo.parse(await host.bl(newRoute, "references", { command: "source" })).lakeId,
    ).toBe(ownerInfo.lakeId);
    const moved = acknowledgement.parse(
      await host.bl(consumer, "reference-fixture", {
        command: "add",
        workspace: newRoute,
        node: firstSource,
      }),
    );
    expect(moved.id).toBe(first.id);
    expect(moved.reference.workspace).toBe(newRoute);
    expect(
      acknowledgement.parse(
        await host.bl(consumer, "reference-fixture", { command: "refresh", id: second.id }),
      ).reference.workspace,
    ).toBe(newRoute);
    expect(
      referencePage.parse(
        await host.bl(consumer, "reference-fixture", { command: "list", lakeId: ownerInfo.lakeId }),
      ).total,
    ).toBe(45);

    await host.botlake(["lake", "stop", "--workspace", newRoute]);
    for (const suffix of ["", "-wal", "-shm"])
      await rm(join(newRoute, `.botlake/world.db${suffix}`), { force: true });
    await host.botlake(["lake", "start", "--workspace", newRoute]);
    const replacement = sourceInfo.parse(
      await host.bl(newRoute, "references", { command: "source" }),
    );
    expect(replacement.lakeId).not.toBe(ownerInfo.lakeId);
    expect(
      (await failure(host, consumer, "reference-fixture", { command: "refresh", id: first.id }))
        .code,
    ).toBe("reference-owner-changed");
    const retained = observedNode.parse(
      await host.bl(consumer, "node", { command: "show", id: first.id }),
    );
    expect(retained.reference).toMatchObject({
      lakeId: ownerInfo.lakeId,
      nodeId: firstSource,
      status: "stale",
    });
    expect(retained.title).toBe("Source 0");
  } finally {
    await host.close();
  }
}, 60000);

test("reference package imports stay inert, selection stays domain-independent and agent admission rejects remote targets", async () => {
  const host = await system();
  try {
    const bare = await host.workspace("installed-only", []);
    const importScript = join(bare, "imports.ts");
    await Bun.write(
      importScript,
      `import { Runtime } from "@botlake/core";
import { references } from "@botlake/extension-references";
const selected = references();
const runtime = new Runtime({ database: ":memory:" });
await runtime.start([]);
console.log(JSON.stringify({ extension: selected.name, operations: runtime.discovery().map((op) => op.name), nodes: runtime.graph.all().length }));
await runtime.stop();`,
    );
    const child = Bun.spawn(["bun", importScript], {
      cwd: bare,
      env: host.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual({
      extension: "references",
      operations: ["bins", "events"],
      nodes: 0,
    });
    await host.botlake(["lake", "start", "--workspace", bare]);
    expect((await failure(host, bare, "reference-fixture", { command: "list" })).code).toBe(
      "not-found",
    );

    const selected = await host.workspace("references-only", ["./references.ts"]);
    await Bun.write(
      join(selected, "references.ts"),
      `import { references } from "@botlake/extension-references"; export default references();`,
    );
    await host.botlake(["lake", "start", "--workspace", selected]);
    expect(
      sourceInfo.parse(await host.bl(selected, "references", { command: "source" })).projections,
    ).toEqual([]);
    const selectedCatalog = z
      .array(z.object({ name: z.string() }))
      .parse(await host.bl(selected, "help", {}))
      .map((operation) => operation.name);
    expect(selectedCatalog).toEqual(["bins", "events"]);

    const owner = await host.workspace("generic-owner", [
      "@botlake/extension-batteries",
      "./references.ts",
    ]);
    const agentBoard = await host.workspace("agent-board", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-flags",
      "@botlake/extension-agents",
      "./references.ts",
      "./reference-fixture.ts",
    ]);
    for (const workspace of [owner, agentBoard])
      await Bun.write(
        join(workspace, "references.ts"),
        `import { references } from "@botlake/extension-references"; export default references();`,
      );
    await Bun.write(join(agentBoard, "reference-fixture.ts"), referenceFixtureModule);
    await host.botlake(["lake", "start", "--workspace", owner]);
    await host.botlake(["lake", "start", "--workspace", agentBoard]);
    const remote = identifier.parse(
      await host.bl(owner, "node", { command: "add", title: "A remote active record" }),
    );
    const imported = acknowledgement.parse(
      await host.bl(agentBoard, "reference-fixture", {
        command: "add",
        workspace: owner,
        node: remote.id,
      }),
    );
    expect(
      (
        await failure(host, agentBoard, "agent", {
          command: "start",
          seat: "not-configured",
          cwd: agentBoard,
          target: imported.id,
          prompt: "Must never launch",
        })
      ).code,
    ).toBe("reference-target");
    expect(await host.bl(agentBoard, "agent", { command: "list" })).toMatchObject({
      runs: [],
      total: 0,
      nextOffset: null,
    });
  } finally {
    await host.close();
  }
}, 60000);

test("queued Agents honor a reference kind constraint when the source classification changes", async () => {
  const host = await system();
  try {
    const source = await board(host, "projection-owner");
    const consumer = await board(host, "projection-agent", [
      "@botlake/extension-identity",
      "./providers.ts",
    ]);
    const marker = join(consumer, "launched.txt");
    const child = join(consumer, "worker.ts");
    await Bun.write(
      child,
      `await Bun.write(${JSON.stringify(marker)}, "admitted");
console.log(JSON.stringify({type:"thread.started",thread_id:"projection-fixture-session"}));
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"done"}}));
console.log(JSON.stringify({type:"turn.completed"}));`,
    );
    await Bun.write(
      join(consumer, "providers.ts"),
      `import { agents, builtinProviders } from "@botlake/extension-agents";
export default agents({providers:[builtinProviders.codex({ command: ["bun", ${JSON.stringify(child)}] })]});`,
    );
    for (const workspace of [source, consumer])
      await host.botlake(["lake", "start", "--workspace", workspace]);
    const remote = identifier.parse(
      await host.bl(source, "node", {
        command: "add",
        title: "Completed contract",
        state: "closed",
        attributes: { contract: true },
      }),
    );
    const target = identifier.parse(
      await host.bl(consumer, "node", {
        command: "add",
        title: "Consume the contract",
      }),
    );
    const imported = acknowledgement.parse(
      await host.bl(consumer, "reference-fixture", {
        command: "add",
        workspace: source,
        node: remote.id,
      }),
    );
    await host.bl(consumer, "edge", {
      command: "add",
      from: target.id,
      to: imported.id,
      relation: "depends-on",
      attributes: { [dependencyAttributes.referenceKinds]: ["fixture/contract"] },
    });
    const ready = async () =>
      readyNodes
        .parse(await host.bl(consumer, "node", { command: "ready" }))
        .nodes.some(({ id }) => id === target.id);
    const changeClassification = async (module: string, kind: string | null) => {
      await Bun.write(join(source, "references.ts"), module);
      await host.botlake(["lake", "restart", "--workspace", source]);
      expect(
        await host.bl(consumer, "reference-fixture", { command: "refresh", id: imported.id }),
      ).toMatchObject({ state: "closed", reference: { kind, status: "current" } });
    };
    expect(await ready()).toBe(true);
    await changeClassification(
      `import { references } from "@botlake/extension-references"; export default references();`,
      null,
    );
    expect(await ready()).toBe(false);
    const run = identifier.parse(
      await host.bl(consumer, "agent", {
        command: "start",
        seat: "codex",
        cwd: consumer,
        target: target.id,
        prompt: "Record admission",
      }),
    );
    await host.bl(consumer, "agent", { command: "reconcile" });
    const show = () => host.bl(consumer, "node", { command: "show", id: run.id });
    expect(await show()).toMatchObject({
      attributes: {
        [agentAttributes.lifecycle]: "pending",
        [agentAttributes.attempt]: 0,
      },
    });
    expect(await Bun.file(marker).exists()).toBe(false);

    await changeClassification(contractProjectionModule, "fixture/contract");
    expect(await ready()).toBe(true);
    await host.bl(consumer, "agent", { command: "reconcile" });
    expect(
      await host.bl(consumer, "await", {
        query: "agent-run-settled",
        params: { runId: run.id },
        minCount: 1,
        timeoutSecs: 10,
      }),
    ).toMatchObject({ reason: "satisfied" });
    expect(await show()).toMatchObject({
      attributes: {
        [agentAttributes.lifecycle]: "completed",
        [agentAttributes.attempt]: 1,
      },
    });
    expect(await Bun.file(marker).text()).toBe("admitted");
  } finally {
    await host.close();
  }
}, 60_000);

test("opening an existing lake invalidates retained observations even without selecting synchronization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "botlake-reference-reopen-"));
  const clock = new ManualClock();
  const remote = new Runtime({ database: join(directory, "remote.db"), clock });
  const database = join(directory, "local.db");
  let local = new Runtime({ database, clock });
  try {
    await remote.start([]);
    await local.start([]);
    const prerequisite = remote.graph.add({ title: "Remote prerequisite", state: "closed" });
    const snapshot = remote.graph.snapshots([prerequisite.id])[0];
    if (snapshot === undefined) throw new Error("Expected authoritative prerequisite snapshot");
    const { id: nodeId, ...facts } = snapshot;
    const imported = local.graph.observeReference(
      { lakeId: remote.graph.lakeId, workspace: "/remote", nodeId },
      { ...facts, kind: "fixture/contract" },
    );
    const dependent = local.graph.add({ title: "Retained local dependent" });
    local.graph.connect(dependent.id, imported.id, "depends-on");
    const isReady = () =>
      local.graph.all({ ready: true, where: q.eq("id", dependent.id) }).length === 1;
    expect(isReady()).toBe(true);
    const observedAt = imported.reference?.observedAt;
    const lakeId = local.graph.lakeId;
    await local.stop();
    local = new Runtime({ database, clock });
    await local.start([]);
    const retained = local.graph.show(imported.id);
    expect(local.graph.lakeId).toBe(lakeId);
    expect(retained.reference).toMatchObject({ status: "stale", observedAt });
    expect(retained.revision).toBeGreaterThan(imported.revision);
    expect(isReady()).toBe(false);
  } finally {
    await local.stop();
    await remote.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("generic readiness honors declared reference kinds while leaving local and unconstrained dependencies unchanged", async () => {
  const directory = await mkdtemp(join(tmpdir(), "botlake-reference-kinds-"));
  const owner = new Runtime({ database: join(directory, "owner.db") });
  const local = new Runtime({ database: join(directory, "local.db") });
  try {
    await owner.start([batteries()]);
    await local.start([batteries()]);
    const remote = identifier.parse(
      await owner.invoke("node", { command: "add", title: "Remote prerequisite", state: "closed" }),
    );
    const facts = owner.graph.snapshots([remote.id])[0];
    if (facts === undefined) throw new Error("Expected authoritative prerequisite");
    const { id: nodeId, ...snapshot } = facts;
    const source = { lakeId: owner.graph.lakeId, workspace: "/owner", nodeId };
    const imported = local.graph.observeReference(source, { ...snapshot, kind: "custom/ready" });
    const constrained = identifier.parse(
      await local.invoke("node", { command: "add", title: "Constrained remote dependency" }),
    );
    const unconstrained = identifier.parse(
      await local.invoke("node", { command: "add", title: "Generic remote dependency" }),
    );
    const locallyDependent = identifier.parse(
      await local.invoke("node", { command: "add", title: "Local dependency" }),
    );
    const localPrerequisite = identifier.parse(
      await local.invoke("node", {
        command: "add",
        title: "Local closed prerequisite",
        state: "closed",
      }),
    );
    const kindConstraint = { [dependencyAttributes.referenceKinds]: ["custom/ready"] };
    await local.invoke("edge", {
      command: "add",
      from: constrained.id,
      to: imported.id,
      relation: "depends-on",
      attributes: kindConstraint,
    });
    await local.invoke("edge", {
      command: "add",
      from: unconstrained.id,
      to: imported.id,
      relation: "depends-on",
    });
    await local.invoke("edge", {
      command: "add",
      from: locallyDependent.id,
      to: localPrerequisite.id,
      relation: "depends-on",
      attributes: kindConstraint,
    });
    const ready = async () =>
      z
        .object({ nodes: z.array(identifier) })
        .parse(
          await local.invoke("node", {
            command: "ready",
            where: q.inArray("id", [constrained.id, unconstrained.id, locallyDependent.id]),
          }),
        )
        .nodes.map((node) => node.id)
        .toSorted();
    expect(await ready()).toEqual(
      [constrained.id, unconstrained.id, locallyDependent.id].toSorted(),
    );
    for (const invalid of [[], [""], ["custom/ready", "custom/ready"], "custom/ready", null, [1]]) {
      const error = await rejected(
        local.invoke("edge", {
          command: "add",
          from: constrained.id,
          to: imported.id,
          relation: "depends-on",
          attributes: { [dependencyAttributes.referenceKinds]: invalid },
        }),
      );
      expect(error).toMatchObject({ code: "dependency-reference-kinds" });
    }
    local.graph.observeReference(source, { ...snapshot, kind: null });
    expect(await ready()).toEqual([unconstrained.id, locallyDependent.id].toSorted());
    local.graph.observeReference(source, { ...snapshot, kind: "custom/other" });
    expect(await ready()).toEqual([unconstrained.id, locallyDependent.id].toSorted());
    await local.invoke("edge", {
      command: "add",
      from: constrained.id,
      to: imported.id,
      relation: "depends-on",
      attributes: { [dependencyAttributes.referenceKinds]: ["custom/ready", "custom/other"] },
    });
    expect(await ready()).toEqual(
      [constrained.id, unconstrained.id, locallyDependent.id].toSorted(),
    );
    local.graph.invalidateReferences({ lakeId: owner.graph.lakeId });
    expect(await ready()).toEqual([locallyDependent.id]);
    local.graph.observeReference(source, { ...snapshot, kind: "custom/other" });
    const replacement = identifier.parse(
      await owner.invoke("node", { command: "add", title: "Replacement source" }),
    );
    await owner.invoke("node", {
      command: "supersede",
      id: remote.id,
      replacement: replacement.id,
    });
    const replaced = owner.graph.snapshots([remote.id])[0];
    if (replaced === undefined) throw new Error("Expected retained replaced source");
    local.graph.observeReference(source, {
      title: replaced.title,
      state: replaced.state,
      revision: replaced.revision,
      kind: "custom/other",
    });
    expect(await ready()).toEqual([locallyDependent.id]);
  } finally {
    await local.stop();
    await owner.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

// -- Private helpers --

async function failure(host: Host, workspace: string, operation: string, input: unknown) {
  const output = await host.cli(
    ["--json", "--workspace", workspace, "--input", JSON.stringify(input), operation],
    false,
  );
  return errorResponse.parse(JSON.parse(z.string().parse(output)));
}

async function untilObserved(
  host: Host,
  workspace: string,
  id: string,
  status: z.output<typeof reference>["status"],
  state: string,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const node = observedNode.parse(await host.bl(workspace, "node", { command: "show", id }));
    if (node.reference.status === status && node.state === state) return;
    if (Date.now() >= deadline) throw new Error(`Reference did not observe ${status}/${state}`);
    await Bun.sleep(50);
  }
}

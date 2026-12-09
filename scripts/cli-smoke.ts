// Usage: bun scripts/cli-smoke.ts [WORLD_DB]
// Audits help and exercises every operation in a fresh disposable lake. With WORLD_DB (such as the
// main checkout's .botlake/world.db), repeats that on this checkout's lake configuration over a copy
// of the database. Opt-in: the copy is real data, so its pending work can launch agents.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";

import { z } from "zod";

import { install, source, system } from "../tests/blackbox/fixtures/system.ts";
import { writeWorkflowExtension } from "../tests/blackbox/fixtures/workflows.ts";

const commandSchema: z.ZodType<Command> = z.lazy(() =>
  z.object({
    description: z.string().min(1),
    commands: z.record(z.string(), commandSchema).optional(),
  }),
);
interface Command {
  description: string;
  commands?: Record<string, Command> | undefined;
}
const helpSchema = z.array(z.object({ name: z.string(), cli: commandSchema }));
const identifier = z.object({ id: z.string() });
const binding = z.object({ identity: z.string(), runId: z.string() });
const nodePage = z.object({
  nodes: z.array(z.object({ id: z.string(), title: z.string(), state: z.string() })),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const identityPageSchema = z.object({
  identities: z.array(
    z.strictObject({
      identity: z.string(),
      nodeId: z.string(),
      provider: z.string(),
      activity: z.string(),
      observedAt: z.number().nullable(),
    }),
  ),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const expected = [
  "agent",
  "await",
  "batch",
  "bins",
  "cron",
  "diary",
  "edge",
  "events",
  "flag",
  "gate",
  "identity",
  "node",
  "query",
  "work",
  "work-agent",
  "workflow",
].toSorted();
const snapshot = Bun.argv[2] === undefined ? undefined : resolve(Bun.argv[2]);
const host = await system();
const measurements: Record<string, unknown> = {};
try {
  await auditOfflineHelp();
  const fresh = await smokeWorkspace("cli-smoke");
  await host.botlake(["lake", "start", "--workspace", fresh]);
  assert.equal(nodePage.parse(await call("cli-smoke", "node", { command: "list" })).total, 0);
  await audit("cli-smoke");
  await exercise("cli-smoke", fresh);

  const seed = await smokeWorkspace("cli-seed");
  const clone = await smokeWorkspace("cli-clone");
  await host.botlake(["lake", "start", "--workspace", seed]);
  await call("cli-seed", "node", { command: "add", title: "Sample project" });
  const task = identifier.parse(
    await call("cli-seed", "work", { command: "create", title: "Seed finished work" }),
  );
  await call("cli-seed", "work", { command: "close", id: task.id });
  const message = identifier.parse(
    await call("cli-seed", "mail", {
      command: "send",
      to: "smoke-recipient",
      subject: "Seed completion notice",
      body: "This synthetic task is finished.",
      about: task.id,
    }),
  );
  const listNodes = { command: "list", limit: 3 };
  const seeded = nodePage.parse(await call("cli-seed", "node", listNodes));
  assert.equal(seeded.total, 3);
  await host.botlake(["lake", "stop", "--workspace", seed]);
  // SQLite writes a consistent standalone snapshot; don't copy WAL files or lake config.
  const database = new Database(join(seed, ".botlake/world.db"), { readonly: true });
  try {
    database.run("VACUUM INTO ?", [join(clone, ".botlake/world.db")]);
  } finally {
    database.close();
  }

  await host.botlake(["lake", "start", "--workspace", clone]);
  await audit("cli-clone", [...expected, "mail"].toSorted());
  const cloned = nodePage.parse(await call("cli-clone", "node", listNodes));
  assert.deepEqual(cloned, seeded);
  const mail = z.object({ about: z.array(z.string()) });
  assert.deepEqual(
    mail.parse(await call("cli-clone", "mail", { command: "read", id: message.id })).about,
    [task.id],
  );
  measurements["cloneNodes"] = cloned.total;
  await exercise("cli-clone", clone);
  if (snapshot !== undefined) await exerciseSnapshot(snapshot);
  console.log(JSON.stringify({ ok: true, measurements }));
} finally {
  await host.close();
}

async function exerciseSnapshot(path: string): Promise<void> {
  const clone = await host.workspace("cli-snapshot", []);
  await cp(join(source, ".botlake"), join(clone, ".botlake"), {
    recursive: true,
    filter: (file) =>
      !["node_modules", "world.db", "world.db-wal", "world.db-shm"].includes(
        file.split("/").at(-1) ?? "",
      ),
  });
  // serialize() uses SQLite's consistent online backup, including committed WAL data.
  const database = new Database(path, { readonly: true });
  try {
    await Bun.write(join(clone, ".botlake/world.db"), database.serialize());
  } finally {
    database.close();
  }
  await writeWorkflowExtension(clone, ["@botlake/extension-workflow/examples/parallel"]);
  await Bun.write(
    join(clone, ".botlake/src/workflow.ts"),
    'export { default } from "../../workflow-extension.ts";\n',
  );
  const clonedLake = z
    .object({ name: z.string() })
    .parse(await host.botlake(["lake", "start", "--workspace", clone])).name;
  await audit(clonedLake, [...expected, "mail"].toSorted());
  const cloned = nodePage.parse(await call(clonedLake, "node", { command: "list", limit: 3 }));
  assert.ok(cloned.total > 0, "The cloned lake must retain real data");
  measurements["snapshotNodes"] = cloned.total;
  await exercise(clonedLake, clone);
}

async function smokeWorkspace(name: "cli-smoke" | "cli-seed" | "cli-clone"): Promise<string> {
  const workspace = join(host.dir, name);
  const config = join(workspace, ".botlake");
  // The seed only selects data extensions: no agent reconciliation or workflow wakes to copy.
  const exerciseLake = name !== "cli-seed";
  const defaults = ["batteries", "identity", "work"];
  if (name !== "cli-smoke") defaults.push("mail");
  if (exerciseLake) defaults.push("cron", "diary", "flags");
  const packages = [
    "@botlake/core",
    "@botlake/native-session",
    ...[
      ...defaults,
      // Package dependency of Work, not selected in this fixture.
      "references",
      ...(exerciseLake ? ["agents", "work-agents", "workflow"] : []),
    ].map((extension) => `@botlake/extension-${extension}`),
  ];
  const dependencies = Object.fromEntries(
    packages.map((pkg) => {
      const tarball = host.packages[pkg];
      assert.ok(tarball !== undefined, `Missing packed package ${pkg}`);
      return [pkg, tarball];
    }),
  );
  await install(config, {
    ...dependencies,
    ...(exerciseLake ? { xstate: "5.33.3", zod: "^4.6.7" } : {}),
  });
  const imports = defaults.map(
    (extension) => `import ${extension} from "@botlake/extension-${extension}";`,
  );
  const extensions = [...defaults];
  if (exerciseLake) {
    await writeWorkflowExtension(config, ["@botlake/extension-workflow/examples/parallel"]);
    imports.push(
      'import { agents } from "@botlake/extension-agents";',
      'import { workAgents } from "@botlake/extension-work-agents";',
      'import workflow from "./workflow-extension.ts";',
    );
    extensions.push(
      "agents({ providers: [] })",
      "workAgents({ checkIntervalMs: 60_000 })",
      "workflow",
    );
  }
  await Bun.write(
    join(config, "lake.ts"),
    `import { createLake } from "@botlake/core";
${imports.join("\n")}

export const lake = createLake({
  name: ${JSON.stringify(name)},
  extensions: [${extensions.join(", ")}],
});
`,
  );
  return workspace;
}

async function auditOfflineHelp(): Promise<void> {
  const paths = [
    ["init"],
    ["start"],
    ["status"],
    ["stop"],
    ["restart-host"],
    ["host-status"],
    ["env"],
    ["env", "add"],
    ["env", "remove"],
    ["lake"],
    ...["start", "restart", "stop", "status", "info", "list", "eval"].map((name) => ["lake", name]),
    ["bin"],
    ...["list", "build", "run"].map((name) => ["bin", name]),
  ];
  const commands = [["--help"], ...paths.map((path) => [...path, "--help"])];
  for (const args of commands) {
    const process = Bun.spawn([host.adminBin, ...args], {
      env: { ...host.env, BL_HOME: join(host.dir, "offline") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}`);
    assert.match(stdout, /^USAGE:?$/imu);
    assert.equal(stderr, "");
  }
  measurements["offlineHelpPaths"] = commands.length;
}

async function call(workspace: string, op: string, input: unknown): Promise<unknown> {
  return host.bl(workspace, op, input);
}

async function audit(workspace: string, expectedOperations = expected): Promise<void> {
  const root = await host.cli(["--workspace", workspace, "help"]);
  const operations = helpSchema.parse(root);
  assert.deepEqual(operations.map(({ name }) => name).toSorted(), expectedOperations);
  let leaves = 0;
  let helpBytes = 0;
  let schemaBytes = 0;
  for (const { name } of operations) {
    for (const tier of ["about", "prime", "schema"]) {
      const detail = await host.cli(["--workspace", workspace, tier, name]);
      if (tier === "schema") {
        assert.notEqual(
          z.array(z.object({ jsonSchema: z.unknown() })).parse(detail)[0]?.jsonSchema,
          null,
        );
        schemaBytes += bytes(detail);
        const contract = z
          .array(
            z.object({
              jsonSchema: z.object({ input: z.looseObject({}), output: z.looseObject({}) }),
            }),
          )
          .parse(detail)[0];
        assert.ok(contract !== undefined);
        if (name === "flag") {
          const input = z.fromJSONSchema(contract.jsonSchema.input);
          assert.ok(input.safeParse({ command: "reset", name: "smoke/flag" }).success);
          assert.ok(input.safeParse({ command: "reset", all: true }).success);
          assert.equal(input.safeParse({ command: "reset" }).success, false);
          assert.equal(
            input.safeParse({ command: "reset", name: "smoke/flag", all: true }).success,
            false,
          );
          assert.equal(z.fromJSONSchema(contract.jsonSchema.output).safeParse(true).success, false);
        }
        if (name === "work-agent")
          assert.equal(
            z
              .object({ type: z.literal("object"), required: z.array(z.string()).length(5) })
              .parse(contract.jsonSchema.output).type,
            "object",
          );
        if (name === "diary") {
          const input = z.fromJSONSchema(contract.jsonSchema.input);
          assert.equal(input.safeParse({ command: "add", text: " \t\n" }).success, false);
          const text = "  raw text \n";
          assert.equal(
            z.object({ text: z.string() }).parse(input.parse({ command: "add", text })).text,
            text,
          );
        }
      }
    }
    await visit([name]);
  }
  measurements[`${workspace}/discovery`] = {
    operations: operations.length,
    leaves,
    rootBytes: bytes(root),
    helpBytes,
    schemaBytes,
  };

  async function visit(path: string[]): Promise<void> {
    const args = ["--workspace", workspace];
    const result = await host.cli([...args, "help", ...path]);
    assert.ok(!JSON.stringify(result).includes('"jsonSchema"'));
    assert.deepEqual(await host.cli([...args, ...path, "--help"]), result);
    helpBytes += bytes(result);
    if (path.length === 1) measurements[`${workspace}/help/${path[0]}`] = bytes(result);
    const command = helpSchema.parse(result)[0]?.cli;
    assert.ok(command !== undefined);
    if (command.commands === undefined) leaves++;
    else for (const name of Object.keys(command.commands)) await visit([...path, name]);
  }
}

async function exercise(workspace: string, cwd: string): Promise<void> {
  const long = "Heavy smoke payload\n".repeat(2500);
  const marker = crypto.randomUUID();
  const created = identifier.parse(
    await call(workspace, "node", { command: "add", title: marker, attributes: { marker, long } }),
  );
  for (let i = 0; i < 5; i++)
    await call(workspace, "node", { command: "add", title: marker, attributes: { marker, long } });
  // Public eval supplies predicate builders, avoiding dependence on their wire representation.
  const evaluate = (body: string) => host.botlake(["lake", "eval", "--workspace", workspace, body]);
  const pages = z.object({ first: nodePage, second: nodePage }).parse(
    await evaluate(`
    const input={command:"list",where:q.eq(q.attr("marker"),${JSON.stringify(marker)}),limit:3};
    const first=await api.call("node",input);
    const second=await api.call("node",{...input,offset:first.nextOffset});
    return {first,second};`),
  );
  assert.equal(pages.first.total, 6);
  assert.equal(pages.first.nextOffset, 3);
  assert.equal(pages.second.nextOffset, null);
  assert.equal(new Set([...pages.first.nodes, ...pages.second.nodes].map(({ id }) => id)).size, 6);
  const summary = await call(workspace, "node", { command: "list", limit: 3 });
  assert.ok(!JSON.stringify(summary).includes(JSON.stringify(long).slice(1, -1)));
  const full = await call(workspace, "node", { command: "show", id: created.id });
  assert.ok(JSON.stringify(full).includes(JSON.stringify(long).slice(1, -1)));
  const expanded = await evaluate(
    `return await api.call("node",{command:"list",where:q.eq(q.attr("marker"),${JSON.stringify(marker)}),lean:false,limit:1});`,
  );
  assert.ok(JSON.stringify(expanded).includes(JSON.stringify(long).slice(1, -1)));
  measurements[`${workspace}/nodeBytes`] = {
    summary: bytes(summary),
    detail: bytes(full),
  };

  const targets = [...pages.first.nodes, ...pages.second.nodes].filter(
    ({ id }) => id !== created.id,
  );
  await call(workspace, "batch", {
    refs: { root: created.id, first: targets[0]?.id, second: targets[1]?.id },
    edges: [
      { op: "upsert", from: "root", to: "first", relation: "smoke", attributes: { long } },
      { op: "upsert", from: "root", to: "second", relation: "smoke", attributes: { long } },
    ],
  });
  const edgePage = await call(workspace, "edge", {
    command: "list",
    id: created.id,
    relation: "smoke",
    limit: 1,
  });
  assert.deepEqual(z.object({ total: z.number(), nextOffset: z.number() }).parse(edgePage), {
    total: 2,
    nextOffset: 1,
  });
  assert.ok(!JSON.stringify(edgePage).includes(JSON.stringify(long).slice(1, -1)));
  const edgeDetail = await call(workspace, "edge", {
    command: "list",
    id: created.id,
    relation: "smoke",
    lean: false,
    limit: 1,
  });
  assert.ok(JSON.stringify(edgeDetail).includes(JSON.stringify(long).slice(1, -1)));

  const native = binding.parse(
    await call(workspace, "agent", {
      command: "native",
      provider: "pi",
      nativeSessionId: marker,
      audience: "agent",
      cwd,
    }),
  );
  const known = [native.identity];
  for (const suffix of ["second", "third"])
    known.push(
      z.object({ identity: z.string() }).parse(
        await call(workspace, "identity", {
          command: "startup",
          provider: "pi",
          nativeSessionId: `${marker}/${suffix}`,
        }),
      ).identity,
    );
  const blocked = await host.bl(
    workspace,
    "node",
    { command: "add", title: "Invalid identity", attributes: { "identity/session": true } },
    false,
  );
  assert.match(z.string().parse(blocked), /identity-guard/u);
  const identityPage = identityPageSchema.parse(
    await call(workspace, "identity", { command: "list", limit: 2 }),
  );
  measurements[`${workspace}/identityPageBytes`] = bytes(identityPage);
  assert.ok(identityPage.total >= 3);
  assert.equal(identityPage.nextOffset, 2);
  const identities = [...identityPage.identities];
  let nextOffset: number | null = identityPage.nextOffset;
  while (nextOffset !== null) {
    const page = identityPageSchema.parse(
      await call(workspace, "identity", { command: "list", limit: 100, offset: nextOffset }),
    );
    assert.equal(page.total, identityPage.total);
    assert.ok(page.nextOffset === null || page.nextOffset > nextOffset);
    identities.push(...page.identities);
    nextOffset = page.nextOffset;
  }
  assert.equal(identities.length, identityPage.total);
  assert.equal(new Set(identities.map(({ identity }) => identity)).size, identityPage.total);
  for (const identity of known) assert.ok(identities.some((entry) => entry.identity === identity));
  await call(workspace, "identity", { command: "show", identity: native.identity });
  const entry = identifier.parse(
    await call(workspace, "diary", { command: "add", identity: native.identity, text: long }),
  );
  await call(workspace, "diary", {
    command: "add",
    identity: native.identity,
    text: "Second entry",
  });
  const diary = await call(workspace, "diary", {
    command: "list",
    identity: native.identity,
    limit: 1,
  });
  assert.ok(!JSON.stringify(diary).includes(JSON.stringify(long).slice(1, -1)));
  const cursor = z.object({ nextCursor: z.string() }).parse(diary).nextCursor;
  const nextDiary = await call(workspace, "diary", {
    command: "list",
    identity: native.identity,
    after: cursor,
    limit: 1,
  });
  assert.equal(z.object({ nextCursor: z.null() }).parse(nextDiary).nextCursor, null);
  assert.ok(
    JSON.stringify(await call(workspace, "diary", { command: "show", id: entry.id })).includes(
      JSON.stringify(long).slice(1, -1),
    ),
  );
  const task = identifier.parse(
    await call(workspace, "work", {
      command: "create",
      title: marker,
      description: long,
      assignee: native.identity,
      by: native.identity,
    }),
  );
  const work = await call(workspace, "work", { command: "list", limit: 3 });
  assert.ok(!JSON.stringify(work).includes(JSON.stringify(long).slice(1, -1)));
  assert.ok(
    JSON.stringify(
      await call(workspace, "work", { command: "show", id: task.id, showDescription: true }),
    ).includes(JSON.stringify(long).slice(1, -1)),
  );
  const assignment = z.object({ assignment: z.object({ id: z.string() }) }).parse(
    await call(workspace, "work", {
      command: "claim",
      id: task.id,
      assignee: native.identity,
      by: native.identity,
    }),
  ).assignment.id;
  await call(workspace, "work-agent", {
    command: "bind",
    task: task.id,
    run: native.runId,
    assignment,
  });
  await call(workspace, "work-agent", {
    command: "heartbeat",
    task: task.id,
    run: native.runId,
    assignment,
    byIdentity: native.identity,
  });
  await call(workspace, "workflow", { command: "catalog" });
  await call(workspace, "workflow", { command: "catalog", name: "parallel" });
  const workflow = z
    .object({ run: identifier, tasks: z.array(identifier) })
    .parse(await call(workspace, "workflow", { command: "start", name: "parallel", input: {} }));
  await call(workspace, "workflow", { command: "show", id: workflow.run.id });
  await call(workspace, "workflow", { command: "show", id: workflow.tasks[0]?.id });
  await call(workspace, "workflow", {
    command: "complete",
    id: workflow.tasks[0]?.id,
    choice: "next",
    data: {},
  });
  await call(workspace, "agent", { command: "list", limit: 2 });
  await call(workspace, "agent", { command: "show", id: native.runId });
  await call(workspace, "agent", {
    command: "activity",
    operation: "peek",
    id: native.runId,
    limit: 1,
  });
  await call(workspace, "flag", {
    command: "set",
    name: "smoke/flag",
    value: true,
    description: "Disposable smoke flag",
  });
  await call(workspace, "flag", { command: "get", name: "smoke/flag" });
  await call(workspace, "flag", { command: "reset", name: "smoke/flag" });
  const events = z
    .array(z.object({ name: z.string() }))
    .parse(await call(workspace, "events", { command: "list" }));
  assert.ok(!JSON.stringify(events).includes('"schema"'));
  await call(workspace, "events", { command: "show", name: events[0]?.name });
  await call(workspace, "bins", { command: "list" });
  const cronPage = z.object({
    items: z.array(z.json()),
    total: z.number(),
    nextOffset: z.number().nullable(),
  });
  for (const command of ["status", "history"])
    for (const details of [false, true])
      cronPage.parse(await call(workspace, "cron", { command, limit: 1, details }));
  const queries = await call(workspace, "query", {});
  assert.ok(!JSON.stringify(queries).includes('"where"'));
  await call(workspace, "query", { name: "node-active" });
  assert.equal(
    z.object({ reason: z.string() }).parse(
      await call(workspace, "await", {
        query: "node-active",
        params: { id: created.id },
        minCount: 1,
        timeoutSecs: 0,
      }),
    ).reason,
    "satisfied",
  );
  const failure = await host.cli(
    ["--workspace", workspace, "--json", "node", "show", "not-a-node"],
    false,
  );
  assert.equal(
    z.object({ code: z.string() }).parse(JSON.parse(z.string().parse(failure))).code,
    "not-found",
  );
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

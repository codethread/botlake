// Exercise repository admission and selection through the real CLI against packed workspace sources.
import assert from "node:assert/strict";
import { join } from "node:path";

import { z } from "zod";

import { system, type System } from "../tests/blackbox/fixtures/system.ts";

const repoCommands = ["create", "update", "list", "tree", "graph"];
const historicKey = "archive\u001B[31m";
const catalog = ["app", "app-tools", "infra", historicKey];
const row = z.object({
  id: z.string(),
  state: z.enum(["open", "closed"]).optional(),
  repos: z.array(z.string()).optional(),
});
const detail = z.object({ item: row, subject: row.optional() });
const page = z.object({
  items: z.array(row),
  total: z.number(),
  nextOffset: z.number().nullable(),
});
const topology = z.object({ nodes: z.array(row), omittedLinks: z.number() });
const fault = z.object({ code: z.string(), message: z.string() });
const help = z.tuple([
  z.object({
    cli: z.object({
      description: z.string(),
      examples: z.array(z.string()).optional(),
      flags: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
]);

type Cli = ReturnType<typeof workspaceCli>;

const host = await system();
try {
  const configured = await host.workspace("work-repos", []);
  const legacy = await host.workspace("work-no-repos", []);
  await writeLake(configured, true);
  await writeLake(legacy, false);
  for (const workspace of [configured, legacy])
    await host.botlake(["lake", "start", "--workspace", workspace]);
  const cli = workspaceCli(host, configured);
  const disabled = workspaceCli(host, legacy);

  for (const command of repoCommands) {
    const [{ cli: enabledHelp }] = help.parse(await cli(["help", "work", command]));
    assert.ok(enabledHelp.flags?.["repo"] !== undefined, `Missing --repo on work ${command}`);
    const repoFlag = z
      .object({
        key: z.literal("repos"),
        type: z.literal("string"),
        multiple: z.literal(true),
        description: z.string(),
      })
      .parse(enabledHelp.flags["repo"]);
    assert.match(repoFlag.description, /bl about work/u);
    const [{ cli: legacyHelp }] = help.parse(await disabled(["help", "work", command]));
    assert.ok(!Object.hasOwn(legacyHelp.flags ?? {}, "repo"));
    assert.doesNotMatch(JSON.stringify(legacyHelp), /--repo\b|bl about work/u);
  }
  for (const command of ["show", "close"]) {
    const [{ cli: leaf }] = help.parse(await cli(["help", "work", command]));
    assert.ok(!Object.hasOwn(leaf.flags ?? {}, "repo"));
  }
  const [{ cli: rootHelp }] = help.parse(await cli(["help", "work"]));
  assert.match(rootHelp.description, /bl about work/u);
  const [{ cli: legacyRootHelp }] = help.parse(await disabled(["help", "work"]));
  assert.doesNotMatch(JSON.stringify(legacyRootHelp), /--repo\b|bl about work/u);
  const [{ about }] = z
    .tuple([z.object({ about: z.string() })])
    .parse(await cli(["about", "work"]));
  assert.ok(about.includes(JSON.stringify(catalog)), about);
  assert.doesNotMatch(JSON.stringify(await disabled(["about", "work"])), /repository keys/u);
  assert.match(JSON.stringify(await cli(["prime", "work"])), /bl about work/u);
  assert.doesNotMatch(JSON.stringify(await disabled(["prime", "work"])), /--repo\b|bl about work/u);

  const legacyTask = await createTask(disabled, "Legacy task");
  assert.equal((await show(disabled, legacyTask)).item.repos, undefined);
  await refuse(disabled, ["work", "list", "--repo", "app"], "argv", /repo/u);
  await refuse(
    cli,
    ["work", "create", "Missing", "--purpose", "implementation"],
    "work-repos",
    /at least one/u,
  );
  for (const key of ["ap", "App", " app", "not-in-catalog"])
    await refuse(
      cli,
      ["work", "create", "Invalid", "--purpose", "implementation", "--repo", key],
      "work-repos",
      /Unknown Work repository/u,
    );
  for (const command of ["list", "tree", "graph"])
    await refuse(cli, ["work", command, "--repo", "ap"], "work-repos", /Unknown Work repository/u);
  await refuse(
    cli,
    ["work", "create", "Not a task", "--kind", "group", "--repo", "app"],
    "validation",
    /input schema validation/u,
  );

  const outer = row.parse(await cli(["work", "create", "Release", "--kind", "group"])).id;
  const inner = row.parse(
    await cli(["work", "create", "Build", "--kind", "group", "--parent", outer]),
  ).id;
  assert.deepEqual((await show(cli, outer)).item.repos, []);
  const appOnly = await createTask(cli, "Application", "--parent", inner, "--repo", "app");
  const primary = await createTask(
    cli,
    "Implementation",
    "--parent",
    inner,
    "--repo",
    "infra",
    "--repo",
    "app",
    "--repo",
    "app",
  );
  const secondary = await createTask(
    cli,
    "Other implementation",
    "--parent",
    inner,
    "--repo",
    "infra",
  );
  const longer = await createTask(
    cli,
    "Separate app tools",
    "--parent",
    inner,
    "--repo",
    "app-tools",
  );
  const past = await createTask(cli, "Historical task", "--parent", inner, "--repo", "app-tools");
  assert.deepEqual((await show(cli, primary)).item.repos, ["app", "infra"]);
  const reviewArgs = ["work", "create", "Review", "--purpose", "review", "--subject", primary];
  await refuse(cli, reviewArgs, "work-repos", /at least one/u);
  const review = row.parse(await cli([...reviewArgs, "--repo", "app-tools"])).id;
  const shownReview = await show(cli, review);
  assert.deepEqual(shownReview.item.repos, ["app-tools"]);
  assert.ok(shownReview.subject !== undefined);
  assert.equal(shownReview.subject.id, primary);
  assert.deepEqual(shownReview.subject.repos, ["app", "infra"]);

  const gate = row.parse(
    await cli([
      "gate",
      "create",
      "Wait for probe",
      "--probe",
      "delay",
      "--param",
      "duration=5m",
      "--dependent",
      primary,
    ]),
  ).id;
  for (const id of [outer, inner])
    await refuse(cli, ["work", "update", id, "--repo", "app"], "work-repos", /Only tasks/u);
  await refuse(
    cli,
    ["work", "update", gate, "--repo", "app"],
    "work-gate",
    /only through the gate API/u,
  );
  for (const id of [outer, inner, gate]) {
    const { attributes } = z
      .object({ attributes: z.record(z.string(), z.unknown()) })
      .parse(await cli(["node", "show", id]));
    assert.ok(!Object.hasOwn(attributes, "work/repos"), id);
  }
  assert.equal((await show(cli, gate)).item.repos, undefined);
  await cli(["work", "update", secondary, "--repo", "app-tools", "--repo", "infra"]);
  assert.deepEqual((await show(cli, secondary)).item.repos, ["app-tools", "infra"]);
  await cli(["work", "update", secondary, "--repo", "infra"]);
  assert.deepEqual((await show(cli, secondary)).item.repos, ["infra"]);
  await cli(["work", "close", past]);
  await cli(["work", "update", past, "--repo", historicKey]);
  assert.deepEqual((await show(cli, past)).item, {
    id: past,
    state: "closed",
    repos: [historicKey],
  });
  for (const id of [outer, inner])
    assert.deepEqual((await show(cli, id)).item.repos, ["app", "app-tools", historicKey, "infra"]);

  const remote = z
    .object({ to: z.string() })
    .parse(
      await cli([
        "work",
        "link",
        primary,
        legacyTask,
        "--relation",
        "depends-on",
        "--to-workspace",
        legacy,
      ]),
    ).to;
  assert.equal(row.parse(await cli(["work", "show", remote])).repos, undefined);
  const unfiltered = page.parse(await cli(["work", "list"]));
  assert.equal(unfiltered.items.find(({ id }) => id === remote)?.id, remote);
  assert.equal(unfiltered.items.find(({ id }) => id === gate)?.id, gate);
  const exact = page.parse(await cli(["work", "list", "--kind", "task", "--repo", "app"]));
  assert.deepEqual(exact.items.map(({ id }) => id).toSorted(), [primary, appOnly].toSorted());
  assert.deepEqual(exact.items.find(({ id }) => id === primary)?.repos, ["app", "infra"]);
  const selected = ["work", "list", "--repo", "app", "--repo", "infra", "--limit", "1"];
  const matches = [primary, secondary, appOnly, outer, inner].toSorted();
  const seen = [];
  for (const [offset] of matches.entries()) {
    const result = page.parse(await cli([...selected, "--offset", String(offset)]));
    assert.equal(result.total, matches.length);
    assert.equal(result.items.length, 1);
    assert.equal(result.nextOffset, offset + 1 === matches.length ? null : offset + 1);
    seen.push(...result.items.map(({ id }) => id));
  }
  assert.deepEqual(seen.toSorted(), matches);
  const historicGroups = page.parse(await cli(["work", "list", "--repo", historicKey]));
  assert.deepEqual(historicGroups.items.map(({ id }) => id).toSorted(), [outer, inner].toSorted());
  for (const group of historicGroups.items)
    assert.deepEqual(group.repos, ["app", "app-tools", historicKey, "infra"]);

  const tree = ["work", "tree", outer, "--repo", "app", "--repo", "infra"];
  for (const format of [[], ["--lean"]]) {
    const { nodes, omittedLinks } = topology.parse(await cli([...tree, ...format]));
    assert.deepEqual(nodes.map(({ id }) => id).toSorted(), matches);
    assert.deepEqual(nodes.find(({ id }) => id === inner)?.repos, [
      "app",
      "app-tools",
      historicKey,
      "infra",
    ]);
    assert.deepEqual(nodes.find(({ id }) => id === primary)?.repos, ["app", "infra"]);
    assert.ok(omittedLinks > 0);
  }
  const rootException = topology.parse(await cli(["work", "tree", longer, "--repo", "app"]));
  assert.deepEqual(rootException.nodes, [{ id: longer, state: "open", repos: ["app-tools"] }]);
  await cli(["work", "link", primary, secondary, "--relation", "depends-on"]);
  await cli(["work", "link", primary, longer, "--relation", "depends-on"]);
  await cli(["work", "link", primary, appOnly, "--relation", "depends-on"]);
  const graph = ["work", "graph", primary, "--repo", "infra", "--repo", "app"];
  for (const format of [[], ["--lean"]]) {
    const result = topology.parse(await cli([...graph, ...format]));
    assert.deepEqual(
      result.nodes.map(({ id }) => id).toSorted(),
      [primary, secondary, appOnly].toSorted(),
    );
    assert.deepEqual(result.nodes.find(({ id }) => id === secondary)?.repos, ["infra"]);
    assert.equal(result.omittedLinks, 3);
  }
  const graphRootException = topology.parse(
    await cli(["work", "graph", primary, "--repo", "app-tools"]),
  );
  assert.deepEqual(
    graphRootException.nodes.map(({ id }) => id).toSorted(),
    [primary, longer].toSorted(),
  );
  const treeText = await readText(host, configured, ...tree, "--format", "text");
  assert.ok(
    treeText.includes(`Repos: ${JSON.stringify(["app", "app-tools", historicKey, "infra"])}`),
  );
  const graphText = await readText(host, configured, ...graph, "--format", "text");
  for (const text of [treeText, graphText]) {
    assert.ok(text.includes('Repos: ["app","infra"]'), text);
    assert.match(text, /links? omitted by .*repo.*filter/u);
    assert.ok(!text.includes("\u001B"));
  }
  const legacyText = await readText(host, legacy, "work", "tree", legacyTask, "--format", "text");
  assert.doesNotMatch(legacyText, /Repos:/u);

  await host.botlake(["lake", "stop", "--workspace", legacy]);
  await writeLake(legacy, true);
  const refused = z
    .string()
    .parse(await host.botlake(["lake", "start", "--workspace", legacy], false));
  assert.ok(refused.includes(legacyTask), refused);
  assert.match(refused, /work\/repos.*offline/u);
  console.log(
    "work repos smoke: conditional metadata; argv/JSON admission; replacement and closed correction; read projections; exact OR/pagination; safe text; historical startup refusal",
  );
} finally {
  await host.close();
}

function workspaceCli(fixture: System, workspace: string) {
  return (args: string[], ok = true) =>
    fixture.cli(["--json", "--workspace", workspace, ...args], ok);
}

function writeLake(workspace: string, enabled: boolean) {
  return Bun.write(
    join(workspace, ".botlake/lake.ts"),
    `
import { createLake } from "@botlake/core";
import batteries from "@botlake/extension-batteries";
import identity from "@botlake/extension-identity";
import { configureWork, delayProbe, references, work } from "@botlake/extension-ct-config";
export const lake = createLake({
  extensions: [batteries, identity, references, ${enabled ? `configureWork({ repos: ${JSON.stringify(catalog)}, probes: [delayProbe] })` : "work"}],
});`,
  );
}

async function createTask(cli: Cli, title: string, ...flags: string[]) {
  return row.parse(await cli(["work", "create", title, "--purpose", "implementation", ...flags]))
    .id;
}

async function show(cli: Cli, id: string) {
  return detail.parse(await cli(["work", "show", id]));
}

async function refuse(cli: Cli, args: string[], code: string, message: RegExp) {
  const result = fault.parse(JSON.parse(z.string().parse(await cli(args, false))));
  assert.equal(result.code, code, result.message);
  assert.match(result.message, message);
}

async function readText(fixture: System, workspace: string, ...args: string[]) {
  const child = Bun.spawn([fixture.blBin, "--workspace", workspace, ...args], {
    cwd: fixture.dir,
    env: fixture.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(code, 0, stderr);
  return stdout;
}

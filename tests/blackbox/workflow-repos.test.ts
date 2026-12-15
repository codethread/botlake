import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { system } from "./fixtures/system.ts";
import { writeWorkflowExtension } from "./fixtures/workflows.ts";

const runSummary = z.object({ id: z.string(), context: z.string() });
const taskId = z.object({ id: z.string() });
const runResult = z.object({ run: runSummary, tasks: z.tuple([taskId]) });
const twoTaskRun = z.object({ tasks: z.tuple([taskId, taskId]) });
const nodeResult = z.object({ attributes: z.record(z.string(), z.unknown()) });
const membersResult = z.object({ items: z.tuple([z.object({ id: z.string() })]) });

const definitionSource = `import { assign, createMachine } from "xstate";
import { z } from "zod";
import { defineWorkflow } from "@botlake/extension-workflow";
const inputSchema = z.object({
  start: z.enum(["static", "rendered", "gate"]).default("static"),
  repos: z.array(z.string()).optional(),
  groupRepos: z.array(z.string()).optional(),
});
const machine = createMachine({
  context: ({ input }) => input,
  meta: {
    title: "Authored context",
    task: ({ context }) => ({ instructions: "Group visits", repos: context.groupRepos }),
  },
  initial: "choose",
  states: {
    choose: { always: [
      { guard: ({ context }) => context.start === "rendered", target: "rendered" },
      { guard: ({ context }) => context.start === "gate", target: "gate" },
      { target: "static" },
    ] },
    static: {
      meta: {
        title: "Static repository task", purpose: "implementation", repos: ["web", "api", "web"],
        commands: { next: "NEXT" }, task: () => ({ instructions: "Begin" }),
      },
      on: { NEXT: { target: "rendered", actions: assign({ repos: ({ event }) => event.data.repos }) } },
    },
    rendered: {
      meta: {
        title: "Rendered repository task", purpose: "implementation",
        commands: { next: "NEXT", finish: "FINISH" },
        task: ({ context }) => ({ instructions: "Continue", repos: context.repos }),
      },
      on: { NEXT: "override", FINISH: "done" },
    },
    override: {
      meta: {
        title: "Repository override task", purpose: "implementation", repos: ["api"],
        commands: { finish: "FINISH" },
        task: ({ context }) => ({ instructions: "Finish", repos: [context.key] }),
      },
      entry: assign({ key: () => "web" }),
      on: { FINISH: "done" },
      initial: "change",
      states: {
        change: {
          meta: {
            title: "Change repository context", purpose: "implementation", repos: ["api"],
            commands: { change: "CHANGE" }, task: () => ({ instructions: "Change the context" }),
          },
          on: { CHANGE: { target: "idle", actions: assign({ key: () => "API" }) } },
        },
        idle: {},
      },
    },
    gate: {
      meta: {
        title: "Gate with a repository", repos: ["api"],
        gate: () => ({ probe: "unused", params: {} }), on: { cleared: "FINISH" },
      },
      on: { FINISH: "done" },
    },
    done: { type: "final" },
  },
});
export const workflow = defineWorkflow({
  name: "repository-visits", version: "1.0.0", description: "Repository membership fixture",
  inputSchema,
  commandSchemas: {
    next: z.object({ repos: z.array(z.string()).optional() }), change: z.object({}), finish: z.object({}),
  },
  runBrief: () => ({ title: "Repository visit run", description: "Fixture" }), machine,
});
`;

test("packed Workflow checks required repositories before checkpoints and publishes authored sets", async () => {
  const fixture = await system();
  try {
    const enable = async (name: string, work: string) => {
      const workspace = await fixture.workspace(name, [
        "@botlake/extension-batteries",
        "@botlake/extension-identity",
        work,
        "./workflow-extension.ts",
      ]);
      if (work === "./work.ts")
        await Bun.write(
          join(workspace, "work.ts"),
          'import { work } from "@botlake/extension-work"; export default work({ repos: ["api", "web"] });',
        );
      const definition = join(workspace, "repository-visits.ts");
      await Bun.write(definition, definitionSource);
      await writeWorkflowExtension(workspace, [definition]);
      await fixture.botlake(["lake", "start", "--workspace", name]);
      const cli = (args: string[], ok = true) => fixture.cli(["--workspace", name, ...args], ok);
      return {
        start: (input: Record<string, unknown>, ok = true) =>
          cli(["workflow", "start", "repository-visits", "--input", JSON.stringify(input)], ok),
        complete: (id: string, choice: string, data: Record<string, unknown> = {}, ok = true) =>
          cli(["workflow", "complete", id, choice, "--data", JSON.stringify(data)], ok),
        node: async (id: string) => nodeResult.parse(await cli(["node", "show", id])).attributes,
        cli,
      };
    };

    const configured = await enable("repo-visits", "./work.ts");
    for (const repos of [undefined, [], ["API"]])
      expect(String(await configured.start({ start: "rendered", repos }, false))).toContain(
        "[work-repos]",
      );
    expect(String(await configured.start({ groupRepos: ["api"] }, false))).toContain(
      "Commandless context groups cannot declare task fields",
    );
    expect(String(await configured.start({ start: "gate" }, false))).toContain(
      "Gate visits cannot declare repositories",
    );
    expect(await configured.cli(["node", "list", "--query", "workflow-runs"])).toMatchObject({
      nodes: [],
    });
    expect(await configured.cli(["work", "list"])).toMatchObject({ items: [], total: 0 });

    const started = await configured.start({});
    const {
      run,
      tasks: [first],
    } = runResult.parse(started);
    expect(await configured.node(first.id)).toMatchObject({ "work/repos": ["api", "web"] });
    const {
      items: [group],
    } = membersResult.parse(await configured.cli(["work", "list", "--parent", run.context]));
    for (const id of [group.id, run.context]) {
      const node = await configured.node(id);
      expect(node["work/kind"]).toBe("group");
      expect(node).not.toHaveProperty("work/repos");
    }

    await configured.cli(["work", "claim", first.id]);
    const before = await configured.cli(["node", "show", run.id]);
    const originalTask = await configured.cli(["work", "show", first.id, "--show-history"]);
    const originalRun = await configured.cli(["workflow", "show", run.id]);
    for (const data of [{}, { repos: [] }, { repos: ["API"] }]) {
      expect(String(await configured.complete(first.id, "next", data, false))).toContain(
        "[work-repos]",
      );
      expect(await configured.cli(["node", "show", run.id])).toEqual(before);
      expect(await configured.cli(["work", "show", first.id, "--show-history"])).toEqual(
        originalTask,
      );
      expect(await configured.cli(["workflow", "show", run.id])).toEqual(originalRun);
    }

    const {
      tasks: [rendered],
    } = runResult.parse(await configured.complete(first.id, "next", { repos: ["web", "api"] }));
    expect(await configured.node(rendered.id)).toMatchObject({ "work/repos": ["api", "web"] });
    const {
      tasks: [override, change],
    } = twoTaskRun.parse(await configured.complete(rendered.id, "next"));
    const frozen = await configured.node(override.id);
    expect(frozen).toMatchObject({ "work/repos": ["web"] });
    // The new context would render an invalid key if Workflow rendered the retained visit again.
    expect(runResult.parse(await configured.complete(change.id, "change")).tasks).toEqual([
      override,
    ]);
    expect(await configured.node(override.id)).toEqual(frozen);
    expect(await configured.complete(override.id, "finish")).toMatchObject({
      run: { id: run.id, status: "complete" },
    });

    const legacy = await enable("legacy-visits", "@botlake/extension-work");
    expect(String(await legacy.start({}, false))).toContain("[work-repos]");
    const {
      tasks: [legacyTask],
    } = runResult.parse(await legacy.start({ start: "rendered" }));
    expect(await legacy.node(legacyTask.id)).not.toHaveProperty("work/repos");
    expect(await legacy.complete(legacyTask.id, "finish")).toMatchObject({
      run: { status: "complete" },
    });
  } finally {
    await fixture.close();
  }
}, 60_000);

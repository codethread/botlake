import { defineOp, jsonSchema, q, requireValue, type Extension } from "@botlake/core";
import { gateProbes, workAbandonment, workGateChanged } from "@botlake/extension-work";
import { z } from "zod";

import { workflowAbout } from "./about.ts";
import { workflowCatalogue } from "./catalogue.ts";
import type { Definition } from "./definition.ts";
import { workflowService } from "./engine.ts";
import { workflowAttributes } from "./node-model.ts";

export { workflowRun } from "./engine.ts";
export {
  defineWorkflow,
  type Definition,
  type GateEventData,
  type Metadata,
  type ResolvedTask,
} from "./definition.ts";
export {
  workflowAttributes,
  workflowLocatorSchema,
  workflowNamespace,
  workflowRelationNamespace,
  workflowRelations,
  workflowResultSchema,
  workflowSnapshotSchema,
} from "./node-model.ts";

const text = z.string().trim().min(1);
const input = z.compile(
  z.discriminatedUnion("command", [
    z.strictObject({
      command: z.literal("catalog"),
      name: text.optional(),
    }),
    z.strictObject({
      command: z.literal("start"),
      name: text,
      input: jsonSchema.default({}),
      parent: text.optional(),
    }),
    z.strictObject({
      command: z.literal("show"),
      id: text,
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().nonnegative().default(0),
      historyOffset: z.number().int().nonnegative().default(0),
    }),
    z.strictObject({
      command: z.literal("complete"),
      id: text,
      choice: text,
      data: jsonSchema.default({}),
    }),
    z.strictObject({ command: z.literal("abandon"), id: text, reason: text }),
  ]),
);

export interface WorkflowOptions {
  /** Trusted definitions selected explicitly for this lake. */
  definitions?: readonly Definition[] | undefined;
}

export function workflows(configuration: WorkflowOptions = {}): Extension {
  const catalogue = workflowCatalogue(configuration.definitions ?? []);
  return {
    name: "workflow",
    source: import.meta.url,
    requires: ["identity", "work"],
    activate(ctx) {
      const service = workflowService(ctx, catalogue);
      gateProbes(ctx).provide(async (key) => catalogue.probe(key));
      workAbandonment(ctx).provide((request) => service.abandon(request));
      ctx.on(workGateChanged, ({ id, to }) => service.reactToGate(id, to));
      ctx.registerQuery("workflow-runs", {
        where: q.eq(q.attr(workflowAttributes.root), true),
        description: "Private workflow execution checkpoints",
      });
      ctx.registerQuery("workflow-tasks", {
        where: q.eq(q.attr(workflowAttributes.task), true),
        description: "Workflow-authored Work tasks",
      });
      ctx.register(
        defineOp({
          name: "workflow",
          input,
          output: jsonSchema,
          jsonSchema: { input, output: jsonSchema },
          about: workflowAbout,
          primer: [
            "Start an authored definition to create a context Work group and its ready visits.",
            "Claim tasks with work claim, and inspect each task before completion for instructions and outcome schemas.",
            "For review visits, record a verdict with work assess before completion.",
            "Submit an outcome with workflow complete; generic work close records closure only.",
            "Use work abandon ID --reason TEXT (or workflow abandon) to withdraw without submitting an outcome.",
          ].join(" "),
          cli: {
            description: "Discover, start, inspect and explicitly advance authored workflows",
            examples: [
              "bl workflow catalog",
              "bl workflow start NAME --input '{}'",
              "bl workflow show RUN_ID",
              "bl workflow complete TASK_ID CHOICE --data '{}'",
              'bl workflow abandon RUN_ID --reason "No longer appropriate"',
            ],
            commands: {
              catalog: {
                description:
                  "List all configured definitions (unpaged), or inspect one definition's input schema and constraints",
                examples: ["bl workflow catalog", "bl workflow catalog NAME"],
                positionals: [
                  {
                    name: "name",
                    type: "string",
                    description: "Configured workflow name; omit when listing",
                  },
                ],
              },
              start: {
                description:
                  "Create a context Work group from a configured workflow; returns the first page of the run view",
                examples: [
                  'bl workflow start NAME --input \'{"customer":"Acme"}\'',
                  "bl workflow show RUN_ID --offset 20",
                ],
                positionals: [
                  {
                    name: "name",
                    type: "string",
                    required: true,
                    description: "Configured workflow name",
                  },
                ],
                flags: {
                  input: {
                    type: "json",
                    description: "Initial input validated by the definition (default {})",
                  },
                  parent: {
                    type: "string",
                    description:
                      "Optional existing open Work group containing the new context group",
                  },
                },
              },
              show: {
                description:
                  "Show a run's pending actions and decisions, or a worker task's full instructions and schemas",
                examples: [
                  "bl workflow show RUN_ID",
                  "bl workflow show TASK_ID",
                  "bl workflow show RUN_ID --offset 20",
                  "bl workflow show RUN_ID --history-offset 20",
                ],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Workflow run ID or authored worker task ID",
                  },
                ],
                flags: {
                  limit: {
                    type: "number",
                    description:
                      "Run page size for tasks and history: integer, default 20, min 1, max 100",
                  },
                  offset: {
                    type: "number",
                    description:
                      "Start index (default 0); continue at taskPage.nextOffset until null",
                  },
                  "history-offset": {
                    key: "historyOffset",
                    type: "number",
                    description:
                      "Start index (default 0); continue at historyPage.nextOffset until null",
                  },
                },
              },
              complete: {
                description:
                  "Submit an authored outcome and publish the next Work atomically; returns the updated run view",
                examples: [
                  "bl workflow complete TASK_ID CHOICE --data '{}'",
                  "bl workflow show RUN_ID --history-offset 20",
                ],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Authored worker task ID, not run ID",
                  },
                  {
                    name: "choice",
                    type: "string",
                    required: true,
                    description: "Choice declared for this task; inspect bl workflow show TASK_ID",
                  },
                ],
                flags: {
                  data: {
                    type: "json",
                    description: "JSON outcome validated by the choice schema (default {})",
                  },
                },
              },
              abandon: {
                description:
                  "Alias for work abandon: ends the run, clears pending publication and closes outstanding Work",
                examples: ['bl workflow abandon RUN_ID --reason "No longer appropriate"'],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Workflow run or authored visit ID",
                  },
                ],
                flags: {
                  reason: {
                    type: "string",
                    required: true,
                    description: "Required nonempty reason retained with actor attribution",
                  },
                },
              },
            },
          },
          handler(value, _ctx, invocation) {
            switch (value.command) {
              case "catalog":
                return service.catalog(value.name);
              case "start":
                return service.start(value.name, value.input, value.parent, invocation.identity);
              case "show":
                return service.show(value.id, {
                  limit: value.limit,
                  offset: value.offset,
                  historyOffset: value.historyOffset,
                });
              case "complete":
                return service.complete(value.id, value.choice, value.data, invocation.identity);
              case "abandon":
                return workAbandonment(ctx).abandon({
                  id: value.id,
                  reason: value.reason,
                  by: requireValue(
                    invocation.identity,
                    "Supply caller identity to abandon a workflow",
                  ),
                });
            }
          },
        }),
      );
      ctx.resource({
        async start() {
          // Configured probe providers may require Workflow; all must register before recovery.
          for (const run of ctx.graph.all({ where: q.eq(q.attr(workflowAttributes.root), true) }))
            if (run.state === "active") await service.reconcile(run.id);
          for (const node of ctx.graph.all({ where: q.eq(q.attr(workflowAttributes.gate), true) }))
            if (node.attributes[workflowAttributes.consumed] !== true)
              await service.reactToGate(node.id);
        },
        stop() {},
      });
    },
  };
}

export default workflows();

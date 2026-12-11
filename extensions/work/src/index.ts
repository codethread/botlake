/* oxlint-disable import/max-dependencies -- Work composes its domain modules into one extension. */
import {
  defineOp,
  Fault,
  jsonSchema,
  q,
  requireValue,
  runtimeExtension,
  type RuntimeExtension,
} from "@botlake/core";
import type { ReferenceLibrary } from "@botlake/extension-references";
import { match } from "ts-pattern";
import { z } from "zod";

import { workAbandonment } from "./abandonment.ts";
import { diagnoseWork, diagnosticLimitsSchema, workDependencies } from "./diagnostics.ts";
import { registerWorkEvents } from "./events.ts";
import { workLinks } from "./links.ts";
import { workAttributes, workRelations } from "./node-model.ts";
import { registerGateEvaluation, type ProbeDefinition } from "./probes.ts";
import { renderWorkTopology } from "./render.ts";
import { createInput, listInput, updateInput, workStore } from "./store.ts";
import { treeInput } from "./topology.ts";
import type { WorkDetail, WorkStore } from "./types.ts";

export {
  workAbandonment,
  type AbandonmentCooperation,
  type AbandonmentProvider,
  type AbandonmentRequest,
} from "./abandonment.ts";
export { workAssignmentEstablished, workChanged, workGateChanged } from "./events.ts";
export {
  assignmentSchema,
  gatePolicySchema,
  gateStatusSchema,
  storedCriterionSchema,
  workAttributes,
  workDataSchema,
  workRelations,
  workNamespace,
} from "./node-model.ts";
export type { StoredCriterion, WorkData, WorkLinkRelation } from "./node-model.ts";
export { transitionGate } from "./gates.ts";
export {
  defineProbe,
  gateProbes,
  gateService,
  type ProbeDefinition,
  type ProbeVerdict,
} from "./probes.ts";
export { workStore } from "./store.ts";
export { workLinks, type WorkLink, type WorkLinkResult } from "./links.ts";
export { diagnoseWork, workDependencies } from "./diagnostics.ts";
export type {
  WorkAddress,
  ObservedWork,
  WorkDependencyPage,
  WorkDiagnosticOptions,
  WorkDiagnosis,
} from "./diagnostics.ts";
export { workReferenceProjections } from "./references.ts";
export type {
  AbandonmentResult,
  Assignment,
  Attribution,
  CreateItem,
  Criterion,
  CriterionChange,
  Gate,
  GateCommand,
  GatePolicy,
  GateStatus,
  Group,
  ListOptions,
  Page,
  Task,
  UpdateItem,
  WorkDetail,
  WorkItem,
  WorkStore,
  WorkSummary,
  WorkGraphOptions,
  WorkTreeOptions,
  WorkTopology,
  WorkTopologyNode,
  WorkTopologyOptions,
} from "./types.ts";

export const brief = [
  "Use Botlake to track tasks, shared context groups, and machine-checked gates.",
  "Before tracking work, run `bl prime work` once per session.",
  "When work is blocked on a machine-checkable condition, create a gate with `bl gate create … --dependent TASK`.",
].join("\n");

const about = [
  "Tasks express work, groups supply shared context, and gates evaluate trusted configured probes.",
  "Description is the brief, notes hold conclusions, and optional criteria constrain closure.",
  "Only groups can be parents. Groups stay open until explicitly closed, which requires every descendant task to be closed.",
  "Dependencies determine readiness and can target tasks, groups or gates; references only retain connections.",
  "A dependency does not assert success: either closed gate outcome satisfies readiness, and gates never enter queues.",
  "Remote prerequisites require a source-verified task, group or gate with a current closed observation.",
  "Stale or missing observations wait.",
  "Diagnosis follows recorded prerequisites, including closed historical work; cycles do not establish current blockedness.",
  "Reopen only for recovery; prior resolutions stay intact until explicitly corrected or reopened.",
  "Abandon is terminal withdrawal: it preserves completed history and cooperates with Workflow to stop pending actions.",
  "Release requires the current assignment token, so stale observations cannot clear a newer owner.",
  "List defaults to open work; search includes closed work.",
  "Tasks may record complexity (low, medium, high: how hard for the agent, counting what it can copy), scale (small, medium, large: how much to do) and precedent (files to copy as path or path:line from the git root, or absolute for another repo; --no-precedent means none exist; list and tree show only a precedentCount, show has the paths). Unset means unassessed.",
].join(" ");

const text = z.string().trim().min(1);
const attribution = { by: text.optional() };
const item = { id: text };
const relation = z.enum([workRelations.dependsOn, workRelations.references]);
const topologyInput = treeInput.extend({ format: z.enum(["json", "text"]).optional() });
const linkInput = { from: text, to: text, relation, toWorkspace: text.optional() };
const showInput = z.strictObject({
  command: z.literal("show"),
  ...item,
  showDescription: z.boolean().default(false),
  showNotes: z.boolean().default(false),
  showCriteria: z.boolean().default(false),
  showContext: z.boolean().default(false),
  showHistory: z.boolean().default(false),
  showGateConfig: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().nonnegative().default(0),
});
const input = z.compile(
  z.discriminatedUnion("command", [
    z.discriminatedUnion("kind", [
      createInput.options[0].extend({
        command: z.literal("create"),
        kind: z.literal("task").default("task"),
        noPrecedent: z.boolean().optional(),
      }),
      createInput.options[1].extend({ command: z.literal("create") }),
    ]),
    updateInput.extend({
      command: z.literal("update"),
      ...item,
      noPrecedent: z.boolean().optional(),
    }),
    listInput.extend({ command: z.literal("list") }),
    topologyInput.extend({ command: z.literal("tree") }),
    topologyInput
      .extend({
        command: z.literal("graph"),
        direction: z.enum(["prerequisites", "dependents"]).optional(),
      })
      .refine(
        (value) => value.direction === undefined || value.id !== undefined,
        "Direction requires an id",
      ),
    showInput,
    z.strictObject({ command: z.literal("close"), ...item, ...attribution }),
    z.strictObject({ command: z.literal("abandon"), ...item, reason: text, ...attribution }),
    z.strictObject({ command: z.literal("reopen"), ...item, reason: text, ...attribution }),
    z.strictObject({
      command: z.literal("claim"),
      ...item,
      assignee: text.optional(),
      ...attribution,
    }),
    z.strictObject({
      command: z.literal("release"),
      ...item,
      assignmentId: text,
      reason: text,
      ...attribution,
    }),
    z
      .strictObject({
        command: z.literal("move"),
        ...item,
        parent: text.optional(),
        root: z.boolean().default(false),
      })
      .refine(
        (value) => value.root !== (value.parent !== undefined),
        "Supply either --parent GROUP or --root",
      ),
    z.strictObject({ command: z.literal("link"), ...linkInput }),
    z.strictObject({ command: z.literal("unlink"), ...linkInput }),
    z.strictObject({ command: z.literal("diagnose"), ...item, ...diagnosticLimitsSchema.shape }),
    z.strictObject({
      command: z.literal("dependencies"),
      ...item,
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().nonnegative().default(0),
    }),
    z.discriminatedUnion("operation", [
      z.strictObject({
        command: z.literal("criterion"),
        operation: z.literal("add"),
        ...item,
        condition: text,
        ...attribution,
      }),
      z.strictObject({
        command: z.literal("criterion"),
        operation: z.enum(["resolve", "correct", "reopen"]),
        ...item,
        criterion: text,
        text,
        ...attribution,
      }),
    ]),
  ]),
);

export interface WorkOptions {
  /** Shared library, explicitly selected alongside Work when cross-lake links are enabled. */
  references?: ReferenceLibrary | undefined;
  /** Trusted named probes used to evaluate machine-checked prerequisites. */
  probes?: ProbeDefinition[] | undefined;
}

export function work(configuration: WorkOptions = {}): RuntimeExtension<WorkStore> {
  return runtimeExtension({
    name: "work",
    source: import.meta.url,
    requires: [
      "identity",
      ...(configuration.references === undefined ? [] : [configuration.references.name]),
    ],
    activate(ctx) {
      registerWorkEvents(ctx);
      const store = workStore(ctx);
      registerGateEvaluation(ctx, configuration.probes ?? []);
      const links = workLinks(ctx, configuration.references?.get(ctx));
      ctx.registerQuery("work-items", {
        where: q.eq(q.attr(workAttributes.item), true),
        description: "Tasks, context groups and machine-checked gates",
      });
      ctx.register(
        defineOp({
          name: "work",
          input,
          output: jsonSchema,
          jsonSchema: { input, output: jsonSchema },
          about,
          primer: [
            "Find ready unassigned AFK work with list --view available, or HITL work with --view human --assignee IDENTITY.",
            "Read the brief before acting: bl work show ID --show-description --show-context --show-criteria.",
            "Claim before starting; a claim reserves responsibility, not proof of execution.",
            "When blocked on a machine-checkable condition, create a gate with bl gate create … --dependent TASK.",
            "New scope is new work, so create a task rather than widening the current one.",
            "When creating a task, set --complexity, --scale and --precedent if you can judge them; leave unset otherwise.",
            "Record a concise outcome in notes. Close the task once its outcome is met, unless asked only to report.",
            "Use work abandon ID --reason TEXT to withdraw work without claiming success.",
          ].join(" "),
          cli: {
            description: "Create, route, inspect and close tasks, context groups and gates",
            examples: [
              'bl work create "Investigate alternatives" --description "Answer with supporting evidence"',
              'bl work create "Delivery context" --kind group',
              "bl work list --view available",
              "bl work list --view human --assignee IDENTITY",
              "bl work show ID --show-description --show-context",
              "bl work tree --lean",
              "bl work graph ID --show-description --show-criteria",
            ],
            commands: {
              create: {
                description:
                  "Create a task by default or a non-assignable context group; returns id, kind and state",
                examples: [
                  'bl work create "Investigate alternatives" --criterion "Compare three options"',
                  'bl work create "Delivery context" --kind group --description "Shared constraints"',
                ],
                positionals: [
                  {
                    name: "title",
                    type: "string",
                    required: true,
                    description: "Short task or group title",
                  },
                ],
                flags: {
                  kind: { type: "string", description: "task (default) or group" },
                  description: { type: "string", description: "Local brief (default empty)" },
                  notes: { type: "string", description: "Initial task findings (default absent)" },
                  parent: {
                    type: "string",
                    description: "Context group; omitted leaves this item at the root",
                  },
                  criterion: {
                    key: "acceptanceCriteria",
                    type: "string",
                    multiple: true,
                    description: "Repeat per task condition; optional",
                  },
                  assignee: {
                    type: "string",
                    description:
                      "Initial responsible identity; omitted leaves it unassigned; HITL work is routed to them",
                  },
                  audience: { type: "string", description: "AFK or HITL; default AFK" },
                  origin: { type: "string", description: "planned or unplanned; default planned" },
                  priority: { type: "string", description: "P0 (highest) through P4; default P2" },
                  ...assessmentFlags,
                  ...precedentFlags,
                  prerequisite: {
                    key: "prerequisites",
                    type: "string",
                    multiple: true,
                    description: "Repeat with each direct prerequisite ID",
                  },
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              show: {
                description:
                  "Return metadata, counts and paged relationships; references return an observed summary and owner",
                examples: [
                  "bl work show TASK --show-description --show-notes --show-criteria",
                  "bl work show GROUP --show-context --limit 50",
                ],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  "show-description": {
                    key: "showDescription",
                    type: "boolean",
                    description: "Include the item's local brief (default false)",
                  },
                  "show-notes": {
                    key: "showNotes",
                    type: "boolean",
                    description: "Include task findings and references (default false)",
                  },
                  "show-criteria": {
                    key: "showCriteria",
                    type: "boolean",
                    description: "Include task conditions and current assessments (default false)",
                  },
                  "show-context": {
                    key: "showContext",
                    type: "boolean",
                    description:
                      "Include ancestor context summaries; combine with --show-description for their briefs",
                  },
                  "show-history": {
                    key: "showHistory",
                    type: "boolean",
                    description:
                      "Include assignment, criterion, closure and recovery history (default false)",
                  },
                  "show-gate-config": {
                    key: "showGateConfig",
                    type: "boolean",
                    description: "Include gate parameters and retry policy (default false)",
                  },
                  limit: {
                    type: "number",
                    description:
                      "Maximum rows per relationship collection: default 20, min 1, max 100",
                  },
                  offset: {
                    type: "number",
                    description:
                      "Index into each collection (default 0); continue at nextOffset until all three are exhausted",
                  },
                },
              },
              update: {
                description:
                  "Edit open items or replace notes on closed tasks (criteria use criterion); returns id and revision",
                examples: ['bl work update TASK --notes "Findings and references"'],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  title: { type: "string", description: "New title" },
                  description: { type: "string", description: "Replace local brief" },
                  notes: { type: "string", description: "Replace task findings" },
                  audience: { type: "string", description: "AFK or HITL" },
                  origin: { type: "string", description: "planned or unplanned" },
                  priority: { type: "string", description: "P0 (highest) through P4" },
                  complexity: {
                    ...assessmentFlags.complexity,
                    description: "low, medium or high; see create",
                  },
                  scale: {
                    ...assessmentFlags.scale,
                    description: "small, medium or large; see create",
                  },
                  ...precedentFlags,
                  clear: {
                    type: "string",
                    multiple: true,
                    description:
                      "Repeat per field to return to unassessed: complexity, scale or precedent; at least one",
                  },
                  "expected-revision": {
                    key: "expectedRevision",
                    type: "number",
                    description:
                      "Positive integer concurrency check; omit to update current revision",
                  },
                },
              },
              list: {
                description:
                  "Page owned and linked work (queue views are local-only); returns items, total and nextOffset",
                examples: [
                  "bl work list --view available",
                  "bl work list --view human --assignee IDENTITY",
                ],
                flags: {
                  view: {
                    type: "string",
                    description:
                      "all (default), ready, available (ready unassigned AFK), assigned, waiting or human",
                  },
                  state: {
                    type: "string",
                    description:
                      "open (default), closed or all; search defaults to all in view=all; queue views are open-only",
                  },
                  kind: {
                    type: "string",
                    description: "task, group or gate; no kind filter by default",
                  },
                  assignee: {
                    type: "string",
                    description:
                      "Human view requires --assignee or caller identity; other views filter only when supplied",
                  },
                  audience: {
                    type: "string",
                    description: "AFK or HITL; no audience filter by default",
                  },
                  origin: {
                    type: "string",
                    description: "planned or unplanned; no origin filter by default",
                  },
                  complexity: {
                    type: "string",
                    description: "low, medium or high; unassessed tasks never match",
                  },
                  scale: {
                    type: "string",
                    description: "small, medium or large; unassessed tasks never match",
                  },
                  parent: {
                    type: "string",
                    description: "Immediate members of this group; no parent filter by default",
                  },
                  search: {
                    type: "string",
                    description:
                      "Match local title, description and notes, and linked remote titles; view=all includes closed work",
                  },
                  limit: {
                    type: "number",
                    description: "Page size: integer, default 20, min 1, max 100",
                  },
                  offset: {
                    type: "number",
                    description:
                      "Start index (default 0); continue at nextOffset until null; pages are live, not snapshots",
                  },
                },
              },
              tree: {
                description:
                  "Unpaged containment of matching work or ID's descendants (open by default), with summary nodes and edges",
                examples: ["bl work tree --lean", "bl work tree GROUP --state all -sd -ss"],
                positionals: [
                  { name: "id", type: "string", description: "Optional work-item anchor" },
                ],
                flags: topologyFlags(),
              },
              graph: {
                description:
                  "Unpaged dependencies of matching work or links from ID (open by default), with summary nodes and edges",
                examples: ["bl work graph TASK", "bl work graph TASK --direction dependents"],
                positionals: [
                  { name: "id", type: "string", description: "Optional dependency root" },
                ],
                flags: {
                  ...topologyFlags(),
                  direction: {
                    type: "string",
                    description: "prerequisites (default) or dependents; requires ID",
                  },
                },
              },
              diagnose: {
                description:
                  "Trace recorded prerequisites via bounded owner reads; returns paths, unavailable owners and completeness",
                examples: [
                  "bl work diagnose TASK",
                  "bl work diagnose TASK --max-lakes 4 --max-nodes 200 --max-edges 1000",
                ],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Locally owned task or group",
                  },
                ],
                flags: {
                  "max-lakes": {
                    key: "maxLakes",
                    type: "number",
                    description: "Distinct owners including this lake (default 8, maximum 100)",
                  },
                  "max-nodes": {
                    key: "maxNodes",
                    type: "number",
                    description:
                      "Distinct prerequisite nodes inspected (default 1000, maximum 10000)",
                  },
                  "max-edges": {
                    key: "maxEdges",
                    type: "number",
                    description: "Dependency edges read (default 5000, maximum 100000)",
                  },
                },
              },
              dependencies: {
                description:
                  "Page direct, owner-qualified prerequisites without briefs or history; continue at nextOffset until null",
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Locally owned task or group",
                  },
                ],
                flags: {
                  limit: { type: "number", description: "Page size (default 20, maximum 100)" },
                  offset: {
                    type: "number",
                    description:
                      "Continue at nextOffset (default 0). Results can change between page requests.",
                  },
                },
              },
              close: {
                description:
                  "Close a task once its criteria resolve, or a group once its tasks close; gates use gate clear",
                examples: ["bl work close TASK"],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              abandon: {
                description:
                  "Terminally stop work or a cooperating workflow, closing only outstanding contained work",
                examples: ['bl work abandon ID --reason "No longer appropriate"'],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    required: true,
                    description: "Task, group, gate, workflow run or authored workflow visit",
                  },
                ],
                flags: {
                  reason: {
                    type: "string",
                    required: true,
                    description: "Required nonempty reason retained with actor attribution",
                  },
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              reopen: {
                description:
                  "Reopen for recovery, retaining criterion resolutions and closure history; returns id and open state",
                examples: ['bl work reopen TASK --reason "Recheck the result"'],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  reason: {
                    type: "string",
                    required: true,
                    description: "Required recovery reason",
                  },
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              claim: {
                description:
                  "Reserve ready work once any other owner releases it; returns id and assignment (id for --assignment-id)",
                examples: ["bl work claim TASK", "bl work claim TASK --assignee IDENTITY"],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  assignee: {
                    type: "string",
                    description: "Responsible identity; defaults to the invocation caller",
                  },
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              release: {
                description:
                  "Release only the matching assignment, preserving work/history; returns released true or false",
                examples: ['bl work release TASK --assignment-id TOKEN --reason "Handing off"'],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  "assignment-id": {
                    key: "assignmentId",
                    type: "string",
                    required: true,
                    description: "Current assignment fencing token",
                  },
                  reason: {
                    type: "string",
                    required: true,
                    description: "Required release reason",
                  },
                  by: {
                    type: "string",
                    description: "Attribution; defaults to the invocation caller",
                  },
                },
              },
              move: {
                description:
                  "Set one context parent or detach; supply exactly one of --parent and --root",
                examples: ["bl work move TASK --parent GROUP", "bl work move TASK --root"],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  parent: { type: "string", description: "New context group" },
                  root: {
                    type: "boolean",
                    description: "Detach from contextual containment (default false)",
                  },
                },
              },
              link: {
                description:
                  "Add a prerequisite or reference; --to-workspace imports the remote endpoint and returns its local ID",
                examples: [
                  "bl work link TASK BLOCKER --relation depends-on",
                  "bl work link UI_TASK API_TASK --to-workspace api --relation depends-on",
                ],
                positionals: [
                  { name: "from", type: "string", required: true },
                  { name: "to", type: "string", required: true },
                ],
                flags: {
                  "to-workspace": {
                    key: "toWorkspace",
                    type: "string",
                    description: "Owner of TO; omitted treats TO as a local ID",
                  },
                  relation: {
                    type: "string",
                    required: true,
                    description: "depends-on or references",
                  },
                },
              },
              unlink: {
                description:
                  "Remove a prerequisite or reference; remote endpoints use the local import without fetching source",
                examples: ["bl work unlink TASK BLOCKER --relation depends-on"],
                positionals: [
                  { name: "from", type: "string", required: true },
                  { name: "to", type: "string", required: true },
                ],
                flags: {
                  "to-workspace": {
                    key: "toWorkspace",
                    type: "string",
                    description: "Owner of TO; alternatively pass the returned local reference ID",
                  },
                  relation: {
                    type: "string",
                    required: true,
                    description: "depends-on or references",
                  },
                },
              },
              criterion: {
                description: "Manage immutable task conditions and append-only assessments",
                selector: "operation",
                commands: {
                  add: {
                    description:
                      "Append an immutable condition to an open task; returns its criterion ID",
                    examples: ['bl work criterion add TASK "Tests pass"'],
                    positionals: [
                      { name: "id", type: "string", required: true },
                      { name: "condition", type: "string", required: true },
                    ],
                    flags: {
                      by: {
                        type: "string",
                        description: "Attribution; defaults to the invocation caller",
                      },
                    },
                  },
                  resolve: criterionCommand(
                    "Record an assessment, including unmet or no longer required; output retains the condition",
                    'bl work criterion resolve TASK CRITERION "Satisfied by test report"',
                  ),
                  correct: criterionCommand(
                    "Append a corrected assessment without erasing prior history",
                    'bl work criterion correct TASK CRITERION "Correction: report covers all cases"',
                  ),
                  reopen: criterionCommand(
                    "Restore a resolved condition on an open task; TEXT is the required reason",
                    'bl work criterion reopen TASK CRITERION "Evidence needs rechecking"',
                  ),
                },
              },
            },
          },
          handler(value, _ctx, invocation) {
            switch (value.command) {
              case "diagnose": {
                const { command: _, id, ...limits } = value;
                return diagnoseWork(ctx, id, limits, invocation.signal).then((result) =>
                  jsonSchema.parse(result),
                );
              }
              case "dependencies":
                return jsonSchema.parse(
                  workDependencies(ctx, value.id, { limit: value.limit, offset: value.offset }),
                );
              case "tree":
              case "graph": {
                const { command, format, ...options } = value;
                const result = command === "tree" ? store.tree(options) : store.graph(options);
                const selectedFormat =
                  invocation.output.format === "json"
                    ? "json"
                    : (format ?? (invocation.terminal.isTTY ? "text" : "json"));
                return selectedFormat === "text"
                  ? invocation.output.text(renderWorkTopology(result, invocation.terminal.columns))
                  : jsonSchema.parse(result);
              }
              case "create": {
                const { command: _, ...rest } = value;
                const result = store.create({
                  ...(rest.kind === "task" ? withEmptyPrecedent(rest) : rest),
                  by: rest.by ?? invocation.identity ?? undefined,
                });
                return { id: result.id, kind: result.kind, state: result.state };
              }
              case "update": {
                const { command: _, id, ...request } = value;
                const result = store.update(id, withEmptyPrecedent(request));
                return { id, revision: result.revision };
              }
              case "show": {
                const summary = store.summary(value.id);
                if (summary.kind === "reference") return jsonSchema.parse(summary);
                const detail = store.inspect(value.id, {
                  history: value.showHistory,
                  limit: value.limit,
                  offset: value.offset,
                });
                return jsonSchema.parse(projectWorkDetail(detail, value));
              }
              case "list": {
                const { command: _, ...request } = value;
                return jsonSchema.parse(
                  store.list({
                    ...request,
                    assignee:
                      request.assignee ??
                      (request.view === "human" ? (invocation.identity ?? undefined) : undefined),
                  }),
                );
              }
              case "close": {
                const result = store.close(value.id, value.by ?? invocation.identity ?? undefined);
                return {
                  id: result.id,
                  state: result.state,
                  closedBy: result.closedBy,
                  closedAt: result.closedAt,
                };
              }
              case "abandon":
                return workAbandonment(ctx).abandon({
                  id: value.id,
                  reason: value.reason,
                  by: requireValue(
                    value.by ?? invocation.identity,
                    "Supply --by or caller identity",
                  ),
                });
              case "reopen": {
                const result = store.reopen(
                  value.id,
                  value.reason,
                  value.by ?? invocation.identity ?? undefined,
                );
                return { id: result.id, state: result.state };
              }
              case "claim":
                return jsonSchema.parse({
                  id: value.id,
                  assignment: store.claim(
                    value.id,
                    value.assignee ?? invocation.identity ?? undefined,
                    value.by ?? invocation.identity ?? undefined,
                  ),
                });
              case "release":
                return {
                  id: value.id,
                  released: store.release(
                    value.id,
                    value.assignmentId,
                    value.reason,
                    value.by ?? invocation.identity ?? undefined,
                  ),
                };
              case "move": {
                const parent = value.parent ?? null;
                store.move(value.id, parent);
                return { id: value.id, parent };
              }
              case "link":
                return links
                  .link(value, invocation.signal)
                  .then((result) => jsonSchema.parse(result));
              case "unlink":
                return links
                  .unlink(value, invocation.signal)
                  .then((result) => jsonSchema.parse(result));
              case "criterion": {
                if (value.operation === "add")
                  return jsonSchema.parse(
                    store.addCriterion(
                      value.id,
                      value.condition,
                      value.by ?? invocation.identity ?? undefined,
                    ),
                  );
                if (value.operation === "reopen")
                  return jsonSchema.parse(
                    store.reopenCriterion(
                      value.id,
                      value.criterion,
                      value.text,
                      value.by ?? invocation.identity ?? undefined,
                    ),
                  );
                return jsonSchema.parse(
                  store.resolveCriterion(
                    value.id,
                    value.criterion,
                    value.text,
                    value.by ?? invocation.identity ?? undefined,
                    value.operation === "correct",
                  ),
                );
              }
            }
          },
        }),
      );
      return store;
    },
  });
}

export default work();

// -- CLI fragments --

/** `--no-precedent` records that someone looked and found nothing to copy. */
function withEmptyPrecedent<
  T extends { noPrecedent?: boolean | undefined; precedent?: string[] | undefined },
>({ noPrecedent, ...request }: T): Omit<T, "noPrecedent"> {
  if (noPrecedent !== true) return request;
  if (request.precedent !== undefined)
    throw new Fault("work", "Use either --precedent or --no-precedent, not both");
  return { ...request, precedent: [] };
}

const assessmentFlags = {
  complexity: {
    type: "string" as const,
    description: "low, medium or high: how hard for the agent, counting what it can copy",
  },
  scale: {
    type: "string" as const,
    description: "small, medium or large: how much there is to do, regardless of difficulty",
  },
};
const precedentFlags = {
  precedent: {
    type: "string" as const,
    multiple: true as const,
    description:
      "Repeat per file to copy, as path or path:line from the git root, or absolute for another repo; cannot start with - (write ./--name)",
  },
  "no-precedent": {
    key: "noPrecedent",
    type: "boolean" as const,
    description: "Record that nothing exists to copy",
  },
};

function projectWorkDetail(detail: WorkDetail, options: z.infer<typeof showInput>) {
  const { description, ...workItem } = detail.item;
  const projected = match(workItem)
    .with({ kind: "task" }, ({ notes, acceptanceCriteria, ...task }) => ({
      ...task,
      ...(options.showNotes ? { notes } : {}),
      ...(options.showCriteria ? { acceptanceCriteria } : {}),
    }))
    .with({ kind: "gate" }, ({ params, policy, ...gate }) => ({
      ...gate,
      ...(options.showGateConfig ? { params, policy } : {}),
    }))
    .with({ kind: "group" }, (group) => group)
    .exhaustive();
  const { offset, limit } = options;
  const end = offset + limit;
  const { context, prerequisites, references, members } = detail;
  const parent = context.at(-1)?.id ?? null;
  return {
    item: { ...projected, parent, ...(options.showDescription ? { description } : {}) },
    ready: detail.ready,
    counts: {
      noteLines:
        workItem.kind === "task" && workItem.notes !== null && workItem.notes.length > 0
          ? workItem.notes.split(/\r\n|\r|\n/u).length
          : 0,
      criteria: workItem.kind === "task" ? workItem.acceptanceCriteria.length : 0,
      ancestors: context.length,
      prerequisites: prerequisites.length,
      references: references.length,
      members: members.total,
    },
    prerequisites: prerequisites.slice(offset, end),
    references: references.slice(offset, end),
    members,
    nextOffset: end < Math.max(members.total, prerequisites.length, references.length) ? end : null,
    ...(options.showContext
      ? {
          context: context.map(({ description: ancestorBrief, ...group }) =>
            options.showDescription ? { ...group, description: ancestorBrief } : group,
          ),
        }
      : {}),
    ...(options.showHistory ? { history: detail.history } : {}),
  };
}

function topologyFlags() {
  return {
    format: {
      type: "string" as const,
      description:
        "json or text; default text on a terminal, JSON otherwise; global --json forces JSON",
    },
    state: {
      type: "string" as const,
      description:
        "open (default), closed or all; omittedLinks counts scoped links crossing this filter",
    },
    lean: {
      type: "boolean" as const,
      description:
        "Only id, title and state per node (default false); overrides detail flags, preserves edges",
    },
    "show-description": {
      short: "sd",
      key: "showDescription",
      type: "boolean" as const,
      description: "Include each node's local description (default false)",
    },
    "show-criteria": {
      short: "ss",
      key: "showCriteria",
      type: "boolean" as const,
      description: "Include task conditions and current assessments (default false; not history)",
    },
  };
}

function criterionCommand(description: string, example: string) {
  return {
    description,
    examples: [example],
    positionals: [
      { name: "id", type: "string" as const, required: true },
      { name: "criterion", type: "string" as const, required: true },
      { name: "text", type: "string" as const, required: true },
    ],
    flags: {
      by: {
        type: "string" as const,
        description: "Attribution; defaults to the invocation caller",
      },
    },
  };
}

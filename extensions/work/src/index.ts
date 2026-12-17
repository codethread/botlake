import {
  defineOp,
  Fault,
  jsonSchema,
  q,
  requireValue,
  runtimeExtension,
  type Command,
  type RuntimeExtension,
} from "@botlake/core";
import type { ReferenceLibrary } from "@botlake/extension-references";
import { match } from "ts-pattern";
import { z } from "zod";

import { workAbandonment } from "./abandonment.ts";
import { diagnoseWork, diagnosticLimitsSchema, workDependencies } from "./diagnostics.ts";
import { registerWorkEvents } from "./events.ts";
import { workLinks } from "./links.ts";
import { verdictSchema, workAttributes, workRelations } from "./node-model.ts";
import { registerGateEvaluation, type ProbeDefinition } from "./probes.ts";
import { formatRepoKeys, renderWorkTopology } from "./render.ts";
import {
  createGroupInput,
  createTaskInput,
  decideInput,
  deliverInput,
  initializeWorkStore,
  listInput,
  taskCriteria,
  type CriteriaHolder,
  updateInput,
} from "./store.ts";
import { treeInput } from "./topology.ts";
import type { Resource, ReviewSubject, WorkDetail, WorkItem, WorkStore } from "./types.ts";

export {
  workAbandonment,
  type AbandonmentCooperation,
  type AbandonmentProvider,
  type AbandonmentRequest,
} from "./abandonment.ts";
export { workAssignmentEstablished, workChanged, workGateChanged } from "./events.ts";
export {
  acceptanceSchema,
  assessmentSchema,
  assignmentSchema,
  deliverySchema,
  gatePolicySchema,
  gateStatusSchema,
  storedCriterionSchema,
  workAttributes,
  workDataSchema,
  workRelations,
  workNamespace,
} from "./node-model.ts";
export type {
  Acceptance,
  Assessment,
  DeliveryRevision,
  Purpose,
  StoredCriterion,
  Verdict,
  WorkData,
  WorkLinkRelation,
} from "./node-model.ts";
export { transitionGate } from "./gates.ts";
export {
  defineProbe,
  gateProbes,
  gateService,
  type ProbeDefinition,
  type ProbeVerdict,
} from "./probes.ts";
export { createTaskInput, workStore } from "./store.ts";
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
  Creation,
  Criterion,
  CriterionChange,
  DecideInput,
  DeliverInput,
  Delivery,
  Exploration,
  Gate,
  GateCommand,
  GatePolicy,
  GateStatus,
  Group,
  HistoricalNote,
  Implementation,
  ListOptions,
  Page,
  Participant,
  Resource,
  Review,
  ReviewSubject,
  ReviewSummary,
  SourcedResource,
  Task,
  UnclassifiedTask,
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

export const brief =
  "Use Botlake to track tasks, shared context groups, and machine-checked gates.";

const about = [
  "Tasks express work, groups supply shared context, and gates evaluate trusted configured probes.",
  "An exploration resolves uncertainty and records findings.",
  "An implementation carries out a change, including merges, releases and operations, and owns criteria, delivery and acceptance.",
  "A review assesses its subject, whose criteria, delivery and resources are read there rather than copied.",
  "Description is the brief, and any criteria must be resolved before closure.",
  "Notes recorded before this version are read with show --show-history.",
  "Delivery, review verdict, acceptance and closure are separate facts: none is inferred from another.",
  "Closing a review requires a verdict, including changes-needed or cannot-assess. Closing an implementation does not require acceptance.",
  "A review's subject does not affect readiness; make the implementation depend on the review, never the reverse.",
  "Following the live subject cannot prove what a past reviewer saw, so call out changed delivery or criteria on rework.",
  "Resources are named locations (conventionally worktree, branch, pr, plan or document) inherited from containing groups.",
  "They imply neither ownership nor permission to delete.",
  "Tasks older than these purposes show not-recorded facts; classify one deliberately with update --purpose.",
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
  "Icebox takes work out of focus without changing lifecycle, readiness, assignment, links or gates.",
  "It sets the target and its current task and group members, open and closed; work added or moved later keeps its own value, and a member can thaw alone.",
  "List, search, tree and graph hide iced work unless --include-iced; show and relationship summaries still report it.",
  "Tasks may record complexity (low, medium, high: how hard for the agent, counting what it can copy), scale (small, medium, large: how much to do) and precedent (files to copy as path or path:line from the git root, or absolute for another repo; --no-precedent means none exist; list and tree show only a precedentCount, show has the paths). Unset means unassessed.",
].join(" ");

const text = z.string().trim().min(1);
const attribution = { by: text.optional() };
const item = { id: text };
const relation = z.enum([workRelations.dependsOn, workRelations.references]);
const namedResource = z
  .union([z.string(), z.strictObject({ name: text, target: text })])
  .transform((value, ctx): Omit<Resource, "id"> => {
    if (typeof value !== "string") return value;
    const separator = value.indexOf("=");
    const [name, target] = [value.slice(0, separator).trim(), value.slice(separator + 1).trim()];
    if (separator > 0 && name.length > 0 && target.length > 0) return { name, target };
    ctx.addIssue({ code: "custom", message: `Expected resource NAME=TARGET: ${value}` });
    return z.NEVER;
  });
const create = {
  command: z.literal("create"),
  resources: z.array(namedResource).default([]),
};
const createTask = {
  ...create,
  kind: z.literal("task").default("task"),
  noPrecedent: z.boolean().optional(),
};
const deliver = { command: z.literal("deliver"), ...item, ...attribution };
const [snapshot, change, version, unversioned] = deliverInput.shape.revision.options;
const decide = { command: z.literal("decide"), ...item };
const assess = { command: z.literal("assess"), ...item };
const topologyInput = treeInput.extend({ format: z.enum(["json", "text"]).optional() });
const linkInput = { from: text, to: text, relation, toWorkspace: text.optional() };
const showInput = z.strictObject({
  command: z.literal("show"),
  ...item,
  showDescription: z.boolean().default(false),
  showFindings: z.boolean().default(false),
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
      z.discriminatedUnion("purpose", [
        createTaskInput.options[0].extend(createTask),
        createTaskInput.options[1].extend(createTask),
        createTaskInput.options[2].extend(createTask),
      ]),
      createGroupInput.extend(create),
    ]),
    updateInput.extend({
      command: z.literal("update"),
      ...item,
      noPrecedent: z.boolean().optional(),
    }),
    listInput.extend({ command: z.literal("list"), showResources: z.boolean().default(false) }),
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
    z.strictObject({ command: z.literal("icebox"), ...item, thaw: z.boolean().default(false) }),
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
        command: z.literal("resource"),
        operation: z.literal("add"),
        ...item,
        name: text,
        target: text,
      }),
      z.strictObject({
        command: z.literal("resource"),
        operation: z.literal("update"),
        ...item,
        resource: text,
        name: text.optional(),
        target: text.optional(),
      }),
      z.strictObject({
        command: z.literal("resource"),
        operation: z.literal("remove"),
        ...item,
        resource: text,
      }),
    ]),
    z.discriminatedUnion("kind", [
      snapshot.extend({ ...deliver, resource: text }),
      change.extend({ ...deliver, resource: text }),
      version.extend({ ...deliver, resource: text }),
      unversioned.extend({ ...deliver, resource: text }),
      z.strictObject({ ...deliver, kind: z.literal("pending") }),
    ]),
    z.discriminatedUnion("decision", [
      decideInput.extend({ ...decide, ...attribution }),
      z.strictObject({ ...decide, decision: z.literal("pending") }),
    ]),
    z.discriminatedUnion("verdict", [
      z.strictObject({ ...assess, verdict: verdictSchema, rationale: text, ...attribution }),
      z.strictObject({ ...assess, verdict: z.literal("pending"), ...attribution }),
    ]),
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
  /** Exact lake-local keys. When configured, every owned task must name at least one. */
  repos?: readonly string[] | undefined;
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
      const { repos } = configuration;
      const store = initializeWorkStore(ctx, repos);
      const hasRepos = repos !== undefined;
      const taskRepoArg = hasRepos ? " --repo KEY" : "";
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
          about:
            repos === undefined
              ? about
              : [
                  about,
                  `Configured Work repository keys: ${formatRepoKeys(repos)}.`,
                  "All tasks, including reviews, name at least one exact key; groups show the union of all descendant tasks, including closed ones.",
                  "Update replaces a task's set, even on closed tasks. List, tree and graph match any selected key.",
                ].join(" "),
          primer: [
            "Find ready unassigned AFK work with list --view available, or HITL work with --view human --assignee IDENTITY.",
            "Read the brief before acting: bl work show ID --show-description --show-context --show-criteria; a review also shows its subject.",
            "Claim before starting; a claim reserves responsibility, not proof of execution.",
            "When blocked on a machine-checkable condition, create a gate with bl gate create … --dependent TASK.",
            "New scope is new work, so create a task rather than widening the current one.",
            "Give each task its purpose; an exploration records its answer with --findings.",
            ...(hasRepos
              ? ["Every new task needs --repo KEY; see bl about work for exact keys."]
              : []),
            "Record worktrees, branches, PRs and plans with work resource add, not in prose.",
            "After changing something, record the revision with work deliver.",
            "To hand off for review, create it with --purpose review --subject TASK --dependent TASK, then release your assignment.",
            "Record a review verdict and rationale with work assess. Negative reviews can also close.",
            "Ready again does not mean approved: read the reviews in work show, then rework or record work decide.",
            "When creating a task, set --complexity, --scale and --precedent if you can judge them; leave unset otherwise.",
            "Close the task once its outcome is met, unless asked only to report.",
            "Use work abandon ID --reason TEXT to withdraw work without claiming success.",
          ].join(" "),
          cli: {
            description:
              "Create, route, inspect and close tasks, context groups and gates" +
              (hasRepos ? "; see bl about work for repository keys" : ""),
            examples: [
              `bl work create "Compare engines" --purpose exploration --description "Answer with evidence"${taskRepoArg}`,
              'bl work create "Delivery context" --kind group --resource worktree=/path/to/worktree',
              `bl work create "Review the API" --purpose review --subject TASK --dependent TASK${taskRepoArg}`,
              "bl work list --view available",
              "bl work list --view human --assignee IDENTITY",
              "bl work show ID --show-description --show-context",
              "bl work tree --lean",
              "bl work graph ID --show-description --show-criteria",
            ],
            commands: {
              create: {
                description:
                  "Create a task with a purpose, or a non-assignable context group; returns id, kind and state",
                examples: [
                  `bl work create "Add the endpoint" --purpose implementation --criterion "Tests pass"${taskRepoArg}`,
                  `bl work create "Security review" --purpose review --subject TASK --dependent TASK${taskRepoArg}`,
                  'bl work create "Delivery context" --kind group --resource branch=owner/repo:feature',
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
                  ...repoFlag(hasRepos, "Required for tasks only; repeat for each key"),
                  purpose: {
                    type: "string",
                    description: "exploration, implementation or review; required for tasks",
                  },
                  subject: {
                    type: "string",
                    description:
                      "Task under review; required for reviews. It is not a prerequisite",
                  },
                  description: { type: "string", description: "Local brief (default empty)" },
                  findings: { type: "string", description: "Exploration findings (default none)" },
                  parent: {
                    type: "string",
                    description: "Context group; omitted leaves this item at the root",
                  },
                  criterion: {
                    key: "acceptanceCriteria",
                    type: "string",
                    multiple: true,
                    description: "Repeat per implementation condition; optional",
                  },
                  resource: {
                    key: "resources",
                    type: "string",
                    multiple: true,
                    description:
                      "Repeat as NAME=TARGET; conventional names: worktree, branch, pr, plan, document",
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
                  dependent: {
                    key: "dependents",
                    type: "string",
                    multiple: true,
                    description: "Repeat with each existing item that must wait for this one",
                  },
                  by: {
                    type: "string",
                    description: "Creator; defaults to the invocation caller",
                  },
                },
              },
              show: {
                description:
                  "Return metadata, counts, resources, reviews, participants and links; a review includes its subject",
                examples: [
                  "bl work show TASK --show-description --show-findings --show-criteria",
                  "bl work show GROUP --show-context --limit 50",
                ],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  "show-description": {
                    key: "showDescription",
                    type: "boolean",
                    description:
                      "Include the local brief, and the subject's for a review (default false)",
                  },
                  "show-findings": {
                    key: "showFindings",
                    type: "boolean",
                    description:
                      "Include exploration findings, and the subject's for a review (default false)",
                  },
                  "show-criteria": {
                    key: "showCriteria",
                    type: "boolean",
                    description:
                      "Include conditions and resolutions, and the subject's for a review (default false)",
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
                      "Include assignment, criterion, closure, recovery and note history (default false)",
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
                      "Index into each collection (default 0); continue at nextOffset until it is null",
                  },
                },
              },
              update: {
                description:
                  (hasRepos
                    ? "Edit open items, or findings, repositories and a missing purpose on closed tasks"
                    : "Edit open items, or findings and a missing purpose on closed tasks") +
                  "; returns id and revision",
                examples: [
                  'bl work update TASK --findings "Answer and references"',
                  "bl work update OLD_TASK --purpose implementation",
                ],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  title: { type: "string", description: "New title" },
                  ...repoFlag(
                    hasRepos,
                    "Replace task repositories, even when closed; repeat for each key",
                  ),
                  description: { type: "string", description: "Replace local brief" },
                  findings: { type: "string", description: 'Replace findings; "" clears them' },
                  purpose: {
                    type: "string",
                    description:
                      "exploration, implementation or review; retains criteria, as historical where not owned",
                  },
                  subject: {
                    type: "string",
                    description: "Task under review; required when the task becomes a review",
                  },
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
                  ...repoFlag(hasRepos, "Match any supplied repository key; repeat to select more"),
                  purpose: {
                    type: "string",
                    description:
                      "exploration, implementation, review or not-recorded (older unclassified tasks)",
                  },
                  resource: {
                    type: "string",
                    description:
                      "Match resource names or targets, including those inherited from groups",
                  },
                  ...includeIcedFlag,
                  "show-resources": {
                    key: "showResources",
                    type: "boolean",
                    description:
                      "Include own and inherited resources with their source (default false)",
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
                      "Match local title, description, findings, retained notes and own resources, and remote titles; view=all includes closed",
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
                flags: topologyFlags(hasRepos),
              },
              graph: {
                description:
                  "Unpaged dependencies of matching work or links from ID (open by default), with summary nodes and edges",
                examples: ["bl work graph TASK", "bl work graph TASK --direction dependents"],
                positionals: [
                  { name: "id", type: "string", description: "Optional dependency root" },
                ],
                flags: {
                  ...topologyFlags(hasRepos),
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
              resource: {
                description: "Manage named locations; containing groups share theirs with members",
                selector: "operation",
                commands: {
                  add: {
                    description: "Record a location on a task or group; returns its resource ID",
                    examples: [
                      "bl work resource add TASK worktree /path/to/worktree",
                      "bl work resource add GROUP branch owner/repo:feature",
                    ],
                    positionals: [
                      { name: "id", type: "string", required: true },
                      {
                        name: "name",
                        type: "string",
                        required: true,
                        description:
                          "worktree, branch, pr, plan, document or another name; names can repeat",
                      },
                      {
                        name: "target",
                        type: "string",
                        required: true,
                        description: "URL, local path or repository-qualified branch",
                      },
                    ],
                  },
                  update: {
                    description: "Change a resource's name or target, keeping its ID",
                    examples: ["bl work resource update TASK RESOURCE --target owner/repo:renamed"],
                    positionals: [
                      {
                        name: "id",
                        type: "string",
                        required: true,
                        description: "Task or group recording the resource",
                      },
                      { name: "resource", type: "string", required: true },
                    ],
                    flags: {
                      name: { type: "string", description: "New name" },
                      target: { type: "string", description: "New target" },
                    },
                  },
                  remove: {
                    description:
                      "Forget a resource unless a recorded delivery refers to it; the target itself is untouched",
                    examples: ["bl work resource remove TASK RESOURCE"],
                    positionals: [
                      {
                        name: "id",
                        type: "string",
                        required: true,
                        description: "Task or group recording the resource",
                      },
                      { name: "resource", type: "string", required: true },
                    ],
                  },
                },
              },
              deliver: {
                description:
                  "Record an implementation's current delivery, replacing the last; acceptance is unchanged",
                selector: "kind",
                commands: {
                  snapshot: deliverCommand(
                    "Deliver one commit, such as the landed squash",
                    "bl work deliver snapshot TASK --resource branch --commit SHA",
                    { commit: "Commit ID; a branch name is a location, not a revision" },
                  ),
                  change: deliverCommand(
                    "Deliver a range of commits for review",
                    "bl work deliver change TASK --resource branch --base SHA --head SHA",
                    { base: "Commit ID the change starts from", head: "Commit ID it ends at" },
                  ),
                  version: deliverCommand(
                    "Deliver a released or deployed version",
                    "bl work deliver version TASK --resource package --version 1.2.0",
                    { version: "Released or deployed version" },
                  ),
                  unversioned: deliverCommand(
                    "Deliver an operation with nothing to version; the resource is its evidence",
                    "bl work deliver unversioned TASK --resource document",
                    {},
                  ),
                  pending: {
                    description: "Withdraw the recorded delivery",
                    examples: ["bl work deliver pending TASK"],
                    positionals: [{ name: "id", type: "string", required: true }],
                  },
                },
              },
              decide: {
                description:
                  "Record whether an implementation is accepted; independent of reviews and closure",
                selector: "decision",
                commands: {
                  accept: decideCommand(
                    "accepted",
                    "Accept the delivery",
                    'bl work decide accept TASK --rationale "Both reviews approve" --review REVIEW',
                  ),
                  reject: decideCommand(
                    "rejected",
                    "Reject the delivery",
                    'bl work decide reject TASK --rationale "Breaks the public API" --review REVIEW',
                  ),
                  pending: {
                    description: "Return acceptance to pending, for example on rework",
                    examples: ["bl work decide pending TASK"],
                    positionals: [{ name: "id", type: "string", required: true }],
                  },
                },
              },
              assess: {
                description: "Record a review's verdict and rationale; closing it is separate",
                examples: ['bl work assess REVIEW changes-needed --rationale "Breaks the API"'],
                positionals: [
                  { name: "id", type: "string", required: true },
                  {
                    name: "verdict",
                    type: "string",
                    required: true,
                    description: "approve, changes-needed, cannot-assess or pending",
                  },
                ],
                flags: {
                  rationale: { type: "string", description: "Why; required for a verdict" },
                  by: {
                    type: "string",
                    description: "Assessor; defaults to the invocation caller",
                  },
                },
              },
              icebox: {
                description:
                  "Hide a task, or a group and its current members, from listings, or restore with --thaw; returns id, iced and changed",
                examples: ["bl work icebox GROUP", "bl work icebox TASK --thaw"],
                positionals: [
                  { name: "id", type: "string", required: true, description: "Task or group" },
                ],
                flags: {
                  thaw: {
                    type: "boolean",
                    description: "Restore instead of hiding (default false)",
                  },
                },
              },
              close: {
                description:
                  "Close after resolving criteria and recording a verdict for reviews. Groups require all tasks closed.",
                examples: ["bl work close TASK"],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: byFlag,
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
                  ...byFlag,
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
                  ...byFlag,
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
                  ...byFlag,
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
                  ...byFlag,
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
                  ...relationFlag,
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
                  ...relationFlag,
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
                    flags: byFlag,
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
                  ? invocation.output.text(
                      renderWorkTopology(result, invocation.terminal.columns, {
                        repo: options.repos !== undefined,
                        iced: !options.includeIced,
                      }),
                    )
                  : jsonSchema.parse(result);
              }
              case "create": {
                const { command: _, ...rest } = value;
                const result = store.create({
                  ...(rest.kind === "task" ? withEmptyPrecedent(rest) : rest),
                  by: requireValue(
                    rest.by ?? invocation.identity,
                    "Supply --by or caller identity",
                  ),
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
                const { command: _, showResources, ...request } = value;
                const page = store.list({
                  ...request,
                  assignee:
                    request.assignee ??
                    (request.view === "human" ? (invocation.identity ?? undefined) : undefined),
                });
                return jsonSchema.parse(
                  showResources
                    ? {
                        ...page,
                        items: page.items.map((row) => ({
                          ...row,
                          resources: row.kind === "reference" ? [] : store.resources(row.id),
                        })),
                      }
                    : page,
                );
              }
              case "icebox":
                return jsonSchema.parse(store.icebox(value.id, !value.thaw));
              case "close": {
                const result = store.close(value.id, value.by ?? invocation.identity ?? undefined);
                return {
                  id: result.id,
                  state: result.state,
                  closedBy: result.closedBy,
                  closedAt: result.closedAt,
                  ...outstandingResult(result),
                };
              }
              case "resource": {
                if (value.operation === "remove") {
                  store.removeResource(value.id, value.resource);
                  return { id: value.resource, removed: true };
                }
                return jsonSchema.parse(
                  value.operation === "add"
                    ? store.addResource(value.id, { name: value.name, target: value.target })
                    : store.updateResource(value.id, value.resource, {
                        name: value.name,
                        target: value.target,
                      }),
                );
              }
              case "deliver": {
                const { command: _, id, by, ...delivery } = value;
                let delivered = null;
                if (delivery.kind !== "pending") {
                  const { resource, ...revision } = delivery;
                  delivered = { resource, revision };
                }
                return jsonSchema.parse({
                  id,
                  delivery: store.deliver(id, delivered, by ?? invocation.identity ?? undefined),
                });
              }
              case "decide": {
                const decision =
                  value.decision === "pending"
                    ? null
                    : {
                        decision: value.decision,
                        rationale: value.rationale,
                        reviews: value.reviews,
                      };
                const by = value.decision === "pending" ? undefined : value.by;
                const { status } = store.decide(
                  value.id,
                  decision,
                  by ?? invocation.identity ?? undefined,
                );
                return { id: value.id, acceptance: status };
              }
              case "assess":
                return jsonSchema.parse({
                  id: value.id,
                  assessment: store.assess(
                    value.id,
                    value.verdict === "pending"
                      ? null
                      : { verdict: value.verdict, rationale: value.rationale },
                    value.by ?? invocation.identity ?? undefined,
                  ),
                });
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
>(request: T): T {
  if (request.noPrecedent === true) {
    if (request.precedent !== undefined)
      throw new Fault("work", "Use either --precedent or --no-precedent, not both");
    request.precedent = [];
  }
  delete request.noPrecedent;
  return request;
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
const includeIcedFlag = {
  "include-iced": {
    key: "includeIced",
    type: "boolean" as const,
    description: "Also show iced tasks and groups (default false)",
  },
};
/** Creator, Assessor and Decision maker keep their own wording. */
const byFlag = {
  by: { type: "string" as const, description: "Attribution; defaults to the invocation caller" },
};
const relationFlag = {
  relation: { type: "string" as const, required: true, description: "depends-on or references" },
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

type ShowOptions = z.infer<typeof showInput>;

function projectWorkDetail(detail: WorkDetail, options: ShowOptions) {
  const { offset, limit } = options;
  const end = offset + limit;
  const { context, members } = detail;
  const collections = {
    prerequisites: detail.prerequisites,
    references: detail.references,
    resources: detail.resources,
    reviews: detail.reviews,
    participants: detail.participants,
  };
  const subjectResources = detail.subject?.resources ?? [];
  const longest = Math.max(
    members.total,
    subjectResources.length,
    ...Object.values(collections).map((rows) => rows.length),
  );
  return {
    item: { ...projectItem(detail.item, options), parent: context.at(-1)?.id ?? null },
    ready: detail.ready,
    counts: {
      ...contentCounts(detail.item),
      ancestors: context.length,
      ...Object.fromEntries(Object.entries(collections).map(([name, rows]) => [name, rows.length])),
      members: members.total,
    },
    ...(detail.subject === null
      ? {}
      : {
          subject: {
            ...projectSubject(detail.subject.item, options),
            counts: {
              ...contentCounts(detail.subject.item),
              resources: subjectResources.length,
            },
            resources: subjectResources.slice(offset, end),
          },
        }),
    ...Object.fromEntries(
      Object.entries(collections).map(([name, rows]) => [name, rows.slice(offset, end)]),
    ),
    members,
    nextOffset: end < longest ? end : null,
    ...(options.showContext
      ? {
          context: context.map((group) => projectItem(group, options)),
        }
      : {}),
    ...(options.showHistory ? { history: detail.history } : {}),
  };
}

/** What a reviewer needs from the subject; show it directly for its own lifecycle. */
function projectSubject(subject: ReviewSubject["item"], options: ShowOptions) {
  const { id, title, kind, purpose, state, iced, assignee, repos } = subject;
  return {
    id,
    title,
    kind,
    purpose,
    state,
    iced,
    assignee,
    ...(repos === undefined ? {} : { repos }),
    ...(subject.purpose === "implementation"
      ? { delivery: subject.delivery, acceptance: subject.acceptance }
      : {}),
    ...expandedTask(subject, options),
    ...(options.showDescription ? { description: subject.description } : {}),
  };
}

/** One item's facts, with prose and criteria only on request. */
function projectItem({ description, ...workItem }: WorkItem, options: ShowOptions) {
  // Resources are listed once, beside inherited ones and their source.
  const projected = match(workItem)
    .with({ kind: "gate" }, ({ params, policy, ...gate }) => ({
      ...gate,
      ...(options.showGateConfig ? { params, policy } : {}),
    }))
    .with({ kind: "group" }, (group) => {
      const { resources: _resources, ...facts } = group;
      return facts;
    })
    .with({ purpose: "implementation" }, { purpose: "not-recorded" }, (task) => {
      const { resources: _resources, acceptanceCriteria: _criteria, ...facts } = task;
      return { ...facts, ...expandedTask(task, options) };
    })
    .with({ purpose: "exploration" }, (task) => {
      const {
        resources: _resources,
        findings: _findings,
        historicalCriteria: _criteria,
        ...facts
      } = task;
      return { ...facts, ...expandedTask(task, options) };
    })
    .with({ purpose: "review" }, (task) => {
      const { resources: _resources, historicalCriteria: _criteria, ...facts } = task;
      return { ...facts, ...expandedTask(task, options) };
    })
    .exhaustive();
  return { ...projected, ...(options.showDescription ? { description } : {}) };
}

function expandedTask(task: CriteriaHolder & { findings?: string | null }, options: ShowOptions) {
  return {
    ...(options.showFindings && "findings" in task ? { findings: task.findings } : {}),
    ...(options.showCriteria ? taskCriteria(task) : {}),
  };
}

function contentCounts(workItem: WorkItem): { findingLines: number; criteria: number } {
  if (workItem.kind !== "task") return { findingLines: 0, criteria: 0 };
  const findings = workItem.purpose === "exploration" ? workItem.findings : null;
  const { acceptanceCriteria, historicalCriteria } = taskCriteria(workItem);
  return {
    findingLines: findings === null ? 0 : findings.split(/\r\n|\r|\n/u).length,
    criteria: (acceptanceCriteria ?? historicalCriteria ?? []).length,
  };
}

/** Closure never asserts these results, so its acknowledgement states them. */
function outstandingResult(workItem: WorkItem) {
  if (workItem.kind !== "task") return {};
  if (workItem.purpose === "implementation") return { acceptance: workItem.acceptance.status };
  return workItem.purpose === "review" ? { assessment: workItem.assessment.status } : {};
}

function deliverCommand(
  description: string,
  example: string,
  revision: Record<string, string>,
): Command {
  return {
    description,
    examples: [example],
    positionals: [{ name: "id", type: "string", required: true }],
    flags: {
      resource: {
        type: "string",
        required: true,
        description: "Own or inherited resource ID, or a name matching exactly one",
      },
      ...Object.fromEntries(
        Object.entries(revision).map(([name, meaning]) => [
          name,
          { type: "string" as const, required: true, description: meaning },
        ]),
      ),
      ...byFlag,
    },
  };
}

function decideCommand(value: string, description: string, example: string): Command {
  return {
    value,
    description,
    examples: [example],
    positionals: [{ name: "id", type: "string", required: true }],
    flags: {
      rationale: { type: "string", required: true, description: "Why; required" },
      review: {
        key: "reviews",
        type: "string",
        multiple: true,
        description: "Repeat with each review of this task that informed the decision",
      },
      by: { type: "string", description: "Decision maker; defaults to the invocation caller" },
    },
  };
}

function repoFlag(hasRepos: boolean, description: string): NonNullable<Command["flags"]> {
  return hasRepos
    ? {
        repo: {
          key: "repos",
          type: "string",
          multiple: true,
          description: `${description}; see bl about work`,
        },
      }
    : {};
}

function topologyFlags(hasRepos: boolean) {
  return {
    ...repoFlag(
      hasRepos,
      "Match any supplied key; repeat to select more. An explicit root still appears",
    ),
    ...includeIcedFlag,
    format: {
      type: "string" as const,
      description:
        "json or text; default text on a terminal, JSON otherwise; global --json forces JSON",
    },
    state: {
      type: "string" as const,
      description: hasRepos
        ? "open (default), closed or all; omittedLinks counts scoped links crossing the state, repo or iced filter"
        : "open (default), closed or all; omittedLinks counts scoped links crossing the state or iced filter",
    },
    lean: {
      type: "boolean" as const,
      description: hasRepos
        ? "Only id, title, state, iced and applicable repos per node; overrides detail flags, preserves edges"
        : "Only id, title, state and iced per node (default false); overrides detail flags, preserves edges",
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
    flags: byFlag,
  };
}

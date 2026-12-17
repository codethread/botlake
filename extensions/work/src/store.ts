import {
  canonical,
  dependencyAttributes,
  Fault,
  jsonSchema,
  noteAttributes,
  noteRelations,
  q,
  requireValue,
  sql,
  type Attributes,
  type Context,
  type Graph,
  type Mutation,
  type Node,
  type Predicate,
} from "@botlake/core";
import { identityRetentionRequested } from "@botlake/extension-identity";
import { match } from "ts-pattern";
import { z } from "zod";

import { workAssignmentEstablished, workGateChanged } from "./events.ts";
import { transitionGate } from "./gates.ts";
import { migrateUntypedWork, retainExistingParticipants } from "./migration.ts";
import {
  configuredReposSchema,
  repoKeysSchema,
  resourceSchema,
  revisionSchema,
  taskFields,
  text,
  verdictSchema,
  workAttributes,
  workDataSchema,
  workNamespace,
  workRelations,
  gatePolicySchema,
  jsonObjectSchema,
  type Acceptance,
  type Assessment,
  type StoredCriterion,
  type StoredDelivery,
  type TaskData,
  type WorkData,
  type WorkLinkRelation,
} from "./node-model.ts";
import { participants } from "./participants.ts";
import {
  graphInput,
  projectGraph,
  projectTree,
  treeInput,
  type TopologySource,
} from "./topology.ts";
import type {
  AssessInput,
  Assignment,
  Creation,
  CreateItem,
  Criterion,
  DecideInput,
  DeliverInput,
  Delivery,
  Gate,
  GateCommand,
  GatePolicy,
  JsonObject,
  GateTransition,
  Group,
  HistoricalNote,
  IceboxResult,
  Implementation,
  ListOptions,
  Page,
  Resource,
  Review,
  ReviewSubject,
  ReviewSummary,
  SourcedResource,
  Task,
  UpdateItem,
  WorkDetail,
  WorkGraphOptions,
  WorkItem,
  WorkStore,
  WorkSummary,
  WorkTopology,
  WorkTopologyOptions,
  WorkTreeOptions,
} from "./types.ts";

const authority = Symbol("work");
const stores = new WeakMap<Graph, WorkStore>();
const gateLifecycles = new WeakMap<Context, (id: string) => void>();
const workRelationLabels: readonly string[] = Object.values(workRelations);
const ownedWork = q.eq(q.attr(workAttributes.item), true);
const ownedTask = q.and(ownedWork, q.eq(q.attr(workAttributes.kind), "task"));
const requiredReferenceKinds = ["work/task", "work/group", "work/gate"] as const;
const requiredReferenceKindsSchema = z.tuple([
  z.literal("work/task"),
  z.literal("work/group"),
  z.literal("work/gate"),
]);
const resourceInput = resourceSchema.omit({ id: true }).strict();
const assessmentFields = {
  complexity: taskFields.complexity,
  scale: taskFields.scale,
  precedent: taskFields.precedent,
};
const createCommon = {
  title: text,
  description: z.string().default(""),
  parent: text.optional(),
  resources: z.array(resourceInput).default([]),
  prerequisites: z.array(text).default([]),
  dependents: z.array(text).default([]),
  by: text.optional(),
};
const createTask = {
  kind: z.literal("task"),
  ...createCommon,
  assignee: text.optional(),
  audience: taskFields.audience.default("AFK"),
  origin: taskFields.origin.default("planned"),
  priority: taskFields.priority.default("P2"),
  repos: repoKeysSchema.optional(),
  ...assessmentFields,
};
export const createTaskInput = z.discriminatedUnion("purpose", [
  z.strictObject({
    ...createTask,
    purpose: z.literal("exploration"),
    findings: z.string().min(1).optional(),
  }),
  z.strictObject({
    ...createTask,
    purpose: z.literal("implementation"),
    acceptanceCriteria: z.array(text).default([]),
  }),
  z.strictObject({ ...createTask, purpose: z.literal("review"), subject: text }),
]);
export const createGroupInput = z.strictObject({ kind: z.literal("group"), ...createCommon });
const createInput = z.compile(z.discriminatedUnion("kind", [createTaskInput, createGroupInput]));
const gateCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("attempt"),
    round: z.number().int().positive(),
    attempt: z.number().int().positive(),
    at: z.iso.datetime(),
    by: text,
    result: z.discriminatedUnion("outcome", [
      z.object({
        outcome: z.literal("passed"),
        message: text,
        evidence: jsonObjectSchema.optional(),
      }),
      z.object({
        outcome: z.enum(["failed", "errored"]),
        at: z.iso.datetime(),
        message: text,
        evidence: jsonObjectSchema.optional(),
      }),
    ]),
  }),
  z.object({ type: z.literal("retry"), at: z.iso.datetime(), by: text, reason: text }),
  z.object({ type: z.literal("clear"), at: z.iso.datetime(), by: text, message: text }),
  z.object({ type: z.literal("dismiss"), at: z.iso.datetime(), by: text, reason: text }),
]);
export const updateInput = z.compile(
  z.strictObject({
    title: text.optional(),
    description: z.string().optional(),
    findings: z.string().optional(),
    purpose: z.enum(["exploration", "implementation", "review"]).optional(),
    subject: text.optional(),
    audience: taskFields.audience.optional(),
    origin: taskFields.origin.optional(),
    priority: taskFields.priority.optional(),
    repos: repoKeysSchema.optional(),
    ...assessmentFields,
    clear: z
      .array(z.enum(["complexity", "scale", "precedent"]))
      .min(1)
      .optional(),
    expectedRevision: z.number().int().positive().optional(),
  }),
);
const pagination = {
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().nonnegative().default(0),
};
export const listInput = z.compile(
  z.strictObject({
    view: z.enum(["all", "ready", "available", "assigned", "waiting", "human"]).default("all"),
    state: z.enum(["open", "closed", "all"]).optional(),
    kind: z.enum(["task", "group", "gate"]).optional(),
    purpose: z.enum(["exploration", "implementation", "review", "not-recorded"]).optional(),
    resource: text.optional(),
    repos: repoKeysSchema.optional(),
    assignee: text.optional(),
    origin: taskFields.origin.optional(),
    audience: taskFields.audience.optional(),
    complexity: taskFields.complexity,
    scale: taskFields.scale,
    search: text.optional(),
    parent: text.optional(),
    includeIced: z.boolean().default(false),
    ...pagination,
  }),
);
const inspectInput = z.compile(
  z.strictObject({ history: z.boolean().default(false), ...pagination }),
);

export const deliverInput = z.strictObject({ resource: text, revision: revisionSchema });
const graphNote = z.object({ at: z.iso.datetime(), text: z.string() });
const assessInput = z.strictObject({ verdict: verdictSchema, rationale: text });
export const decideInput = z.strictObject({
  decision: z.enum(["accepted", "rejected"]),
  rationale: text,
  reviews: z.array(text).default([]),
});

/** Work-internal synchronous revocation after commit, before queued notifications. */
export function registerGateLifecycle(ctx: Context, changed: (id: string) => void): void {
  gateLifecycles.set(ctx, changed);
}

/** Retrieve the configured store; consumers must declare Work as a prerequisite. */
export function workStore(ctx: Context): WorkStore {
  const store = stores.get(ctx.graph);
  if (store === undefined)
    throw new Fault("dependency", "Work has not activated; select Work and declare it in requires");
  return store;
}

/** Activation is the only authority that can establish repository policy on a graph. */
export function initializeWorkStore(
  ctx: Context,
  configuredRepos: readonly string[] | undefined,
): WorkStore {
  const graph = ctx.graph;
  if (stores.has(graph)) throw new Fault("dependency", "Work has already activated on this graph");
  const catalog =
    configuredRepos === undefined
      ? undefined
      : new Set(configuredReposSchema.parse(configuredRepos));
  migrateUntypedWork(graph);
  retainExistingParticipants(ctx);
  if (catalog !== undefined) assertHistoricalRepos(graph, catalog);
  graph.protect((changes, token) => {
    protect(graph, changes, token);
  });

  function validateTaskRepos(keys: readonly string[] | undefined): string[] | undefined {
    if (catalog === undefined) {
      if (keys !== undefined)
        throw new Fault("work-repos", "This lake has no configured Work repositories");
      return undefined;
    }
    if (keys === undefined || keys.length === 0)
      throw new Fault("work-repos", "Supply at least one configured Work repository", {
        repos: [...catalog],
      });
    for (const key of keys)
      if (!catalog.has(key))
        throw new Fault("work-repos", `Unknown Work repository: ${JSON.stringify(key)}`, {
          repos: [...catalog],
        });
    return [...new Set(keys)].toSorted();
  }

  function create(raw: CreateItem): WorkItem {
    const input = createInput.parse(raw);
    const keys = input.kind === "task" ? validateTaskRepos(input.repos) : undefined;
    return graph.atomic(() => {
      const creation = attribution(input.by);
      const base = {
        description: input.description,
        creator: { status: "recorded" as const, by: creation.by },
        resources: input.resources.map((entry) => ({ id: crypto.randomUUID(), ...entry })),
        closures: [],
        reopenings: [],
        abandonments: [],
        iced: false,
      };
      const data: WorkData =
        input.kind === "group"
          ? { kind: "group", ...base }
          : withPurpose(
              {
                kind: "task",
                ...base,
                notes: null,
                audience: input.audience,
                origin: input.origin,
                priority: input.priority,
                ...(input.complexity === undefined ? {} : { complexity: input.complexity }),
                ...(input.scale === undefined ? {} : { scale: input.scale }),
                ...(input.precedent === undefined ? {} : { precedent: input.precedent }),
                criteria:
                  input.purpose === "implementation"
                    ? input.acceptanceCriteria.map((condition) => ({
                        id: crypto.randomUUID(),
                        condition,
                        ...creation,
                        changes: [],
                      }))
                    : [],
                assignments:
                  input.assignee === undefined ? [] : [newAssignment(input.assignee, input.by)],
              },
              input.purpose,
              "pending",
            );
      if (data.kind === "task" && data.purpose === "exploration" && "findings" in input)
        data.findings = input.findings;
      const node = graph.add({
        title: input.title,
        attributes: {
          [workAttributes.item]: true,
          ...attributesFor(data),
          ...(keys === undefined ? {} : { [workAttributes.repos]: keys }),
        },
      });
      if (input.kind === "task" && input.purpose === "review") setSubject(node.id, input.subject);
      if (input.parent !== undefined) move(node.id, input.parent);
      for (const prerequisite of input.prerequisites)
        link(node.id, prerequisite, workRelations.dependsOn);
      for (const dependent of input.dependents) link(dependent, node.id, workRelations.dependsOn);
      const item = get(node.id);
      if (item.kind === "task" && item.assignment !== null)
        ctx.emit(workAssignmentEstablished, { task: item.id, assignment: item.assignment });
      return item;
    }, authority);
  }

  function get(id: string): WorkItem {
    return itemView(graph.show(id));
  }

  function itemView(node: Node, knownGroupRepos?: string[]): WorkItem {
    const data = read(node);
    const closed = node.state === "closed" ? data.closures.at(-1) : undefined;
    const base = {
      id: node.id,
      title: node.title,
      description: data.description,
      state: node.state === "closed" ? ("closed" as const) : ("open" as const),
      revision: node.revision,
      closedBy: closed?.by ?? null,
      closedAt: closed?.at ?? null,
    };
    if (data.kind === "gate")
      return {
        ...base,
        kind: "gate",
        probe: data.probe,
        params: data.params,
        policy: data.policy,
        status: data.status,
      };
    const created: Creation = { at: node.created_at, ...data.creator };
    if (data.kind === "group")
      return {
        ...base,
        kind: "group",
        created,
        resources: data.resources,
        iced: data.iced,
        ...repoFields(catalog === undefined ? undefined : (knownGroupRepos ?? groupRepos(node.id))),
      };
    const assignment = currentAssignment(data);
    const task = {
      ...base,
      kind: "task" as const,
      created,
      resources: data.resources,
      iced: data.iced,
      ...repoFields(catalog === undefined ? undefined : storedRepos(node)),
      assignee: assignment?.assignee ?? null,
      assignment,
      audience: data.audience,
      origin: data.origin,
      priority: data.priority,
      complexity: data.complexity ?? null,
      scale: data.scale ?? null,
      precedent: data.precedent ?? null,
    };
    const criteria = data.criteria.map(criterionView);
    return match(data)
      .returnType<Task>()
      .with({ purpose: "exploration" }, ({ purpose, findings }) => ({
        ...task,
        purpose,
        findings: findings ?? null,
        historicalCriteria: criteria,
      }))
      .with({ purpose: "implementation" }, ({ purpose, delivery, acceptance }) => ({
        ...task,
        purpose,
        acceptanceCriteria: criteria,
        delivery: deliveryView(delivery),
        acceptance,
      }))
      .with({ purpose: "review" }, ({ purpose, assessment }) => ({
        ...task,
        purpose,
        subject: requireValue(
          outgoing(node.id, workRelations.reviews)[0],
          `Review has no subject: ${node.id}`,
        ),
        assessment,
        historicalCriteria: criteria,
      }))
      .with({ purpose: "not-recorded" }, ({ purpose }) => ({
        ...task,
        purpose,
        acceptanceCriteria: criteria,
      }))
      .exhaustive();
  }

  function update(id: string, raw: UpdateItem): WorkItem {
    const input = updateInput.parse(raw);
    return graph.atomic(() => {
      const item = get(id);
      let data = read(graph.show(id));
      if (item.kind === "gate")
        throw new Fault("work-gate", "Gates are changed only through the gate API");
      if (Object.keys(input).every((key) => key === "expectedRevision"))
        throw new Fault("work", "Supply a field to update");
      if (input.repos !== undefined && data.kind !== "task")
        throw new Fault("work-repos", "Only tasks have explicit Work repositories");
      const keys = input.repos === undefined ? undefined : validateTaskRepos(input.repos);
      // Correct attribution or add a missing purpose without reopening completed scope.
      const recordable = new Set(["findings", "expectedRevision", "repos"]);
      if (data.kind === "task" && data.purpose === "not-recorded")
        for (const key of ["purpose", "subject"]) recordable.add(key);
      if (item.state === "closed" && Object.keys(input).some((key) => !recordable.has(key)))
        throw new Fault("work", "Preserve completed scope; reopen for recovery or create new work");
      if (
        data.kind !== "task" &&
        [
          input.purpose,
          input.subject,
          input.audience,
          input.origin,
          input.priority,
          input.complexity,
          input.scale,
          input.precedent,
          input.clear,
        ].some((value) => value !== undefined)
      )
        throw new Fault("work", "Only tasks have task fields");
      const cleared = new Set(input.clear);
      for (const field of cleared)
        if (input[field] !== undefined)
          throw new Fault("work", `Cannot set and clear ${field} in one update`);
      if (input.description !== undefined) data.description = input.description;
      if (data.kind === "task") {
        if (input.audience !== undefined) data.audience = input.audience;
        if (input.origin !== undefined) data.origin = input.origin;
        if (input.priority !== undefined) data.priority = input.priority;
        if (input.purpose !== undefined && input.purpose !== data.purpose)
          data = reclassify(id, data, input.purpose, input.subject);
        else if (input.subject !== undefined) {
          if (data.purpose !== "review")
            throw new Fault("work-purpose", "Only a review has a subject; combine with --purpose");
          if (data.assessment.status === "recorded")
            throw new Fault(
              "work-purpose",
              "Return the verdict to pending before changing what it assesses",
            );
          setSubject(id, input.subject);
        }
        if (input.complexity !== undefined) data.complexity = input.complexity;
        if (input.scale !== undefined) data.scale = input.scale;
        if (input.precedent !== undefined) data.precedent = input.precedent;
        for (const field of cleared) delete data[field];
      }
      if (input.findings !== undefined) {
        if (data.kind !== "task" || data.purpose !== "exploration")
          throw new Fault("work-purpose", "Only an exploration has findings");
        if (input.findings === "") delete data.findings;
        else data.findings = input.findings;
      }
      graph.update(id, {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
        // A merge patch deletes a key only when it is null.
        attributes: {
          ...inapplicableAttributes(data),
          ...attributesFor(data),
          ...(keys === undefined ? {} : { [workAttributes.repos]: keys }),
          ...Object.fromEntries([...cleared].map((field) => [workAttributes[field], null])),
        },
      });
      return get(id);
    }, authority);
  }

  function reclassify(
    id: string,
    data: TaskData,
    purpose: NonNullable<UpdateItem["purpose"]>,
    subject: string | undefined,
  ): TaskData {
    if (
      (data.purpose === "implementation" &&
        (data.delivery.status === "recorded" || "by" in data.acceptance)) ||
      (data.purpose === "review" && data.assessment.status === "recorded") ||
      (data.purpose === "exploration" && data.findings !== undefined)
    )
      throw new Fault(
        "work-purpose",
        'Return this task\'s recorded delivery, acceptance or assessment to pending, or clear its findings with --findings "", before changing its purpose',
      );
    if (purpose === "review") {
      if (reviewsOf(id).length > 0)
        throw new Fault("work-purpose", "A task with its own reviews cannot become a review");
      setSubject(id, requireValue(subject, "Supply --subject TASK when a task becomes a review"));
    } else {
      if (subject !== undefined) throw new Fault("work-purpose", "Only a review has a subject");
      if (data.purpose === "review") clearSubject(id);
    }
    return withPurpose(data, purpose, data.purpose === "not-recorded" ? "not-recorded" : "pending");
  }

  function setSubject(id: string, subject: string): void {
    const target = get(subject);
    if (target.kind !== "task" || target.purpose === "review" || subject === id)
      throw new Fault("work-purpose", "A review's subject is an implementation or exploration", {
        subject,
      });
    clearSubject(id);
    graph.connect(id, subject, workRelations.reviews);
  }

  function clearSubject(id: string): void {
    for (const previous of outgoing(id, workRelations.reviews)) {
      const subject = taskData(previous);
      if (
        subject.purpose === "implementation" &&
        "reviews" in subject.acceptance &&
        subject.acceptance.reviews.includes(id)
      )
        throw new Fault(
          "work-acceptance",
          "Revise the decision that cites this review before changing its subject or purpose",
          { subject: previous },
        );
      graph.disconnect(id, previous, workRelations.reviews);
    }
  }

  function inspect(
    id: string,
    options: { history?: boolean; limit?: number; offset?: number } = {},
  ): WorkDetail {
    const input = inspectInput.parse(options);
    const item = get(id);
    const data = read(graph.show(id));
    const context: Group[] = [];
    let ancestor = parentOf(id);
    while (ancestor !== null) {
      const group = get(ancestor);
      if (group.kind !== "group") throw new Fault("work", "Invalid contextual parent");
      context.unshift(group);
      ancestor = parentOf(group.id);
    }
    const memberIds = page(outgoing(id, workRelations.parentOf), input.limit, input.offset);
    return {
      item,
      context,
      resources: resources(id),
      subject: item.kind === "task" && item.purpose === "review" ? subjectView(item.subject) : null,
      reviews: reviewsOf(id),
      participants: participants(graph, data),
      ready: ready(id),
      prerequisites: outgoing(id, workRelations.dependsOn).map((target) => summary(target)),
      references: outgoing(id, workRelations.references).map((target) => summary(target)),
      members: { ...memberIds, items: memberIds.items.map((target) => summary(target)) },
      ...(input.history
        ? {
            history: {
              notes: historicalNotes(id, data),
              assignments: data.kind === "task" ? data.assignments : [],
              criteria:
                data.kind === "task"
                  ? data.criteria.map(({ id: criterionId, changes }) => ({
                      id: criterionId,
                      changes,
                    }))
                  : [],
              closures: data.closures,
              reopenings: data.reopenings,
              abandonments: data.abandonments,
            },
          }
        : {}),
    };
  }

  /** Retained Work text first, then note nodes attached to the record, oldest first. */
  function historicalNotes(id: string, data: WorkData): HistoricalNote[] {
    const attached = graph
      .edges(id, noteRelations.notes)
      .flatMap(({ from_id: noteId, to_id: target }) => {
        if (target !== id) return [];
        const { attributes } = graph.show(noteId, { includeArchived: true });
        const note = graphNote.safeParse({
          at: attributes[noteAttributes.at],
          text: attributes[noteAttributes.text],
        });
        // Anything else linked by a stray edge is not a note.
        return note.success ? [{ source: "graph" as const, id: noteId, ...note.data }] : [];
      })
      .toSorted((a, b) => (a.at === b.at ? a.id.localeCompare(b.id) : a.at.localeCompare(b.at)));
    const retained = data.kind === "task" ? data.notes : null;
    return retained === null || retained === ""
      ? attached
      : [{ source: "work", text: retained }, ...attached];
  }

  function subjectView(id: string): ReviewSubject {
    const item = get(id);
    if (item.kind !== "task" || item.purpose === "review")
      throw new Fault("work-purpose", `Invalid review subject: ${id}`);
    return { item, resources: resources(id) };
  }

  function reviewsOf(id: string): ReviewSummary[] {
    return graph
      .edges(id, workRelations.reviews)
      .filter((edge) => edge.to_id === id)
      .flatMap((edge) => {
        const review = get(edge.from_id);
        if (review.kind !== "task" || review.purpose !== "review") return [];
        const { title, state, iced, assignee, assessment } = review;
        return [{ id: review.id, title, state, iced, assignee, assessment }];
      });
  }

  function resources(id: string): SourcedResource[] {
    const found: SourcedResource[] = [];
    let source: string | null = id;
    while (source !== null) {
      const data = read(graph.show(source));
      if (data.kind !== "gate")
        for (const entry of data.resources) found.push({ ...entry, source });
      source = parentOf(source);
    }
    return found;
  }

  function summary(id: string): WorkSummary {
    const node = graph.show(id);
    if (node.reference !== null)
      return {
        id: node.id,
        kind: "reference",
        title: node.title,
        purpose: null,
        state: node.state === "closed" ? "closed" : "open",
        ready: false,
        assignee: null,
        audience: null,
        origin: null,
        priority: null,
        parent: null,
        reference: node.reference,
      };
    return summarize(itemView(node));
  }

  function summarize(item: WorkItem): WorkSummary {
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      purpose: item.kind === "task" ? item.purpose : null,
      state: item.state,
      ready: ready(item.id),
      assignee: item.kind === "task" ? item.assignee : null,
      audience: item.kind === "task" ? item.audience : null,
      origin: item.kind === "task" ? item.origin : null,
      priority: item.kind === "task" ? item.priority : null,
      ...(item.kind === "task" ? assessed(item) : {}),
      ...(item.kind === "gate" ? {} : { iced: item.iced, ...repoFields(item.repos) }),
      parent: parentOf(item.id),
      gate: item.kind === "gate" ? { probe: item.probe, status: item.status } : null,
    };
  }

  function list(raw: ListOptions = {}): Page<WorkSummary> {
    const input = listInput.parse(raw);
    const repos = input.repos === undefined ? undefined : validateTaskRepos(input.repos);
    const state = input.state ?? (input.search === undefined ? "open" : "all");
    const human =
      input.view === "human"
        ? requireValue(input.assignee, "Supply --assignee or caller identity for the human queue")
        : undefined;
    const needle = input.search?.toLowerCase();
    const resource = input.resource?.toLowerCase();
    const where: [Predicate, ...Predicate[]] = [ownedWork];
    if (state !== "all") where.push(q.eq("state", state === "open" ? "active" : "closed"));
    if (input.kind !== undefined) where.push(q.eq(q.attr(workAttributes.kind), input.kind));
    if (input.purpose !== undefined)
      where.push(q.eq(q.attr(workAttributes.purpose), input.purpose));
    if (input.origin !== undefined) where.push(q.eq(q.attr(workAttributes.origin), input.origin));
    if (input.audience !== undefined)
      where.push(q.eq(q.attr(workAttributes.audience), input.audience));
    if (input.complexity !== undefined)
      where.push(q.eq(q.attr(workAttributes.complexity), input.complexity));
    if (input.scale !== undefined) where.push(q.eq(q.attr(workAttributes.scale), input.scale));
    const nodes = graph.all({ where: q.and(...where), includeArchived: true });
    const memberships =
      catalog !== undefined &&
      nodes.some((node) => node.attributes[workAttributes.kind] === "group")
        ? groupRepoIndex(
            graph.all({ where: ownedWork, includeArchived: true }),
            new Map(
              graph
                .edges(undefined, workRelations.parentOf)
                .map((edge) => [edge.to_id, edge.from_id]),
            ),
          )
        : undefined;
    const matches = nodes
      .map((node) => ({ node, item: itemView(node, memberships?.get(node.id)) }))
      .filter(({ node, item }) => {
        if (!input.includeIced && item.kind !== "gate" && item.iced) return false;
        if (
          repos !== undefined &&
          (item.kind === "gate" || item.repos?.some((key) => repos.includes(key)) !== true)
        )
          return false;
        if (input.parent !== undefined && parentOf(item.id) !== input.parent) return false;
        const data = needle === undefined ? null : read(node);
        if (
          needle !== undefined &&
          ![
            item.title,
            item.description,
            ...(data?.kind === "task"
              ? [data.notes ?? "", data.purpose === "exploration" ? (data.findings ?? "") : ""]
              : []),
            ...(item.kind === "gate" ? [] : item.resources.flatMap((entry) => resourceText(entry))),
          ].some((value) => value.toLowerCase().includes(needle))
        )
          return false;
        if (
          resource !== undefined &&
          !resources(item.id)
            .flatMap((entry) => resourceText(entry))
            .some((value) => value.toLowerCase().includes(resource))
        )
          return false;
        if (
          input.assignee !== undefined &&
          (item.kind !== "task" || item.assignee !== input.assignee)
        )
          return false;
        if (input.view === "all") return true;
        if (item.kind === "gate") return false;
        if (item.state !== "open") return false;
        if (input.view === "ready") return ready(item.id);
        if (input.view === "waiting") return !ready(item.id);
        if (item.kind !== "task") return false;
        if (input.view === "assigned") return item.assignee !== null;
        if (input.view === "available")
          return ready(item.id) && item.assignee === null && item.audience === "AFK";
        return ready(item.id) && item.audience === "HITL" && item.assignee === human;
      })
      .map(({ item }) => summarize(item));
    if (
      input.view === "all" &&
      repos === undefined &&
      input.purpose === undefined &&
      input.resource === undefined &&
      input.assignee === undefined &&
      input.audience === undefined &&
      input.origin === undefined &&
      input.complexity === undefined &&
      input.scale === undefined &&
      input.parent === undefined
    ) {
      const linked = graph.all({
        where: q.and(
          q.missing(q.attr(workAttributes.item)),
          q.or(
            q.edgeIn(workRelations.dependsOn, ownedWork),
            q.edgeIn(workRelations.references, ownedWork),
          ),
          ...(state === "all" ? [] : [q.eq("state", state === "open" ? "active" : "closed")]),
        ),
      });
      for (const node of linked) {
        if (node.reference === null) continue;
        if (input.kind !== undefined && node.reference.kind !== `work/${input.kind}`) continue;
        if (needle !== undefined && !node.title.toLowerCase().includes(needle)) continue;
        matches.push(summary(node.id));
      }
    }
    return page(
      matches.toSorted((a, b) => {
        const urgency = (a.priority ?? "P4").localeCompare(b.priority ?? "P4");
        return urgency === 0 ? a.id.localeCompare(b.id) : urgency;
      }),
      input.limit,
      input.offset,
    );
  }

  function tree(options: WorkTreeOptions = {}): WorkTopology {
    const parsed = treeInput.parse(options);
    if (parsed.repos !== undefined) parsed.repos = validateTaskRepos(parsed.repos);
    return topologyDetails(projectTree(topologySource(false), parsed), parsed);
  }

  function topologyGraph(options: WorkGraphOptions = {}): WorkTopology {
    const parsed = graphInput.parse(options);
    if (parsed.repos !== undefined) parsed.repos = validateTaskRepos(parsed.repos);
    return topologyDetails(projectGraph(topologySource(true), parsed), parsed);
  }

  function groupRepos(id: string): string[] {
    const keys = new Set<string>();
    for (const node of graph.subgraph(id).nodes)
      if (ownedWorkKind(node, "task")) for (const key of storedRepos(node)) keys.add(key);
    return [...keys].toSorted();
  }

  function topologySource(includeReferences: boolean): TopologySource {
    const nodes = graph.all({
      where: ownedWork,
      includeArchived: true,
    });
    if (includeReferences) {
      const local = new Set(nodes.map((node) => node.id));
      const seen = new Set(local);
      for (const edge of graph.edges(undefined, workRelations.dependsOn)) {
        if (!local.has(edge.from_id) || seen.has(edge.to_id)) continue;
        const endpoint = graph.show(edge.to_id);
        if (endpoint.reference !== null) {
          nodes.push(endpoint);
          seen.add(endpoint.id);
        }
      }
    }
    const states = new Map(nodes.map((node) => [node.id, node.state]));
    const workEdges = (relation: string) =>
      graph
        .edges(undefined, relation)
        .filter((edge) => states.has(edge.from_id) && states.has(edge.to_id))
        .map((edge) => ({ from: edge.from_id, to: edge.to_id }));
    const parentEdges = workEdges(workRelations.parentOf);
    const dependencyEdges = workEdges(workRelations.dependsOn);
    const parents = new Map(parentEdges.map((edge) => [edge.to, edge.from]));
    const memberships = catalog === undefined ? undefined : groupRepoIndex(nodes, parents);
    const waiting = new Set(
      graph
        .edges(undefined, workRelations.dependsOn)
        .filter((edge) => states.has(edge.from_id) && !prerequisiteSatisfied(edge.to_id))
        .map((edge) => edge.from_id),
    );
    const summaries = nodes.map((node): WorkSummary => {
      if (node.reference !== null) return summary(node.id);
      const data = read(node);
      return {
        id: node.id,
        title: node.title,
        kind: data.kind,
        purpose: data.kind === "task" ? data.purpose : null,
        state: node.state === "closed" ? "closed" : "open",
        ready: node.state === "active" && !waiting.has(node.id),
        assignee: data.kind === "task" ? (currentAssignment(data)?.assignee ?? null) : null,
        audience: data.kind === "task" ? data.audience : null,
        origin: data.kind === "task" ? data.origin : null,
        priority: data.kind === "task" ? data.priority : null,
        ...(data.kind === "task" ? assessed(data) : {}),
        ...(data.kind === "gate" ? {} : { iced: data.iced }),
        ...repoFields(
          memberships === undefined || data.kind === "gate"
            ? undefined
            : data.kind === "task"
              ? storedRepos(node)
              : (memberships.get(node.id) ?? []),
        ),
        parent: parents.get(node.id) ?? null,
        gate: data.kind === "gate" ? { probe: data.probe, status: data.status } : null,
      };
    });
    return { summaries, parentEdges, dependencyEdges };
  }

  function topologyDetails(view: WorkTopology, options: WorkTopologyOptions): WorkTopology {
    if (
      options.lean === true ||
      (options.showDescription !== true && options.showCriteria !== true)
    )
      return view;
    return {
      ...view,
      nodes: view.nodes.map((node) => {
        if ("kind" in node && node.kind === "reference") return node;
        const detail = itemView(graph.show(node.id), "repos" in node ? node.repos : undefined);
        return {
          ...node,
          ...(options.showDescription === true ? { description: detail.description } : {}),
          ...(options.showCriteria === true && detail.kind === "task" ? taskCriteria(detail) : {}),
        };
      }),
    };
  }

  /** Set the target and its current task and group descendants; a repeat converges. */
  function icebox(id: string, iced: boolean): IceboxResult {
    return graph.atomic(() => {
      const target = graph.show(id);
      const { kind } = read(target);
      if (kind === "gate") throw new Fault("work-gate", "Only tasks and groups can be iced");
      const scope = kind === "group" ? graph.subgraph(id, workRelations.parentOf).nodes : [target];
      let changed = 0;
      for (const node of scope) {
        const data = read(node);
        if (data.kind === "gate" || data.iced === iced) continue;
        // A merge patch deletes the key on thaw; setAttributes would store the null.
        graph.update(node.id, { attributes: { [workAttributes.iced]: iced ? true : null } });
        changed += 1;
      }
      return { id, iced, changed };
    }, authority);
  }

  function close(id: string, by?: string): WorkItem {
    return graph.atomic(() => {
      const item = get(id);
      if (item.kind === "gate")
        throw new Fault("work-gate", "Gates are updated only by gate record");
      if (item.state === "closed") return item;
      const data = read(graph.show(id));
      if (data.kind === "task") {
        const unresolved = data.criteria.filter(
          (criterion) => criterionView(criterion).state === "open",
        );
        if (unresolved.length > 0)
          throw new Fault("criteria", "Resolve every criterion before closing", {
            criteria: unresolved.map(({ id: criterionId }) => criterionId),
          });
        if (data.purpose === "review" && data.assessment.status !== "recorded")
          throw new Fault(
            "work-assessment",
            "Record a verdict with work assess before closing a review",
          );
        releaseCurrent(data, "closed", by);
      } else {
        assertClosedTasks(graph, id);
      }
      data.closures.push(attribution(by));
      graph.update(id, {
        state: "closed",
        attributes: attributesFor(data),
      });
      return get(id);
    }, authority);
  }

  function abandon(id: string, reason: string, by?: string) {
    const parsedReason = text.parse(reason);
    const actor = text.parse(requireValue(by, "Supply --by or caller identity"));
    return graph.atomic(() => {
      get(id);
      const tasks: string[] = [];
      const gates: string[] = [];
      const groups: string[] = [];

      const abandonItem = (itemId: string, requested: boolean): void => {
        const item = get(itemId);
        if (item.kind === "group")
          for (const child of outgoing(itemId, workRelations.parentOf)) abandonItem(child, false);

        const node = graph.show(itemId);
        const data = read(node);
        if (node.state === "closed") {
          if (requested) {
            const previous = data.abandonments.at(-1);
            if (previous !== undefined && previous.reason !== parsedReason)
              throw new Fault(
                "work-abandonment",
                "Abandonment retry must use the original reason",
                {
                  id: itemId,
                },
              );
            if (previous === undefined) {
              data.abandonments.push({ ...attribution(actor), reason: parsedReason });
              graph.setAttributes(itemId, attributesFor(data));
            }
          }
          return;
        }

        const abandoned = { ...attribution(actor), reason: parsedReason };
        data.abandonments.push(abandoned);
        data.closures.push({ by: actor, at: abandoned.at });
        if (data.kind === "task") {
          releaseCurrent(data, parsedReason, actor);
          tasks.push(itemId);
        } else if (data.kind === "gate") {
          const from = data.status;
          data.status = { status: "dismissed", ...abandoned };
          gates.push(itemId);
          ctx.emit(workGateChanged, { id: itemId, from, to: data.status });
          graph.afterCommit(() => gateLifecycles.get(ctx)?.(itemId));
        } else {
          groups.push(itemId);
        }
        graph.update(itemId, { state: "closed", attributes: attributesFor(data) });
      };

      abandonItem(id, true);
      return {
        item: get(id),
        tasks,
        gates,
        groups,
        abandonment: requireValue(
          read(graph.show(id)).abandonments.at(-1),
          "Missing abandonment attribution",
        ),
      };
    }, authority);
  }

  function createGate(input: {
    title: string;
    description?: string;
    parent?: string;
    probe: string;
    params: JsonObject;
    policy: GatePolicy;
    dependents?: string[];
    by: string;
  }): Gate {
    const parsed = z
      .strictObject({
        title: text,
        description: z.string().default(""),
        parent: text.optional(),
        probe: text,
        params: jsonObjectSchema,
        policy: gatePolicySchema,
        dependents: z.array(text).default([]),
        by: text,
      })
      .parse(input);
    return graph.atomic(() => {
      const data: WorkData = {
        kind: "gate",
        description: parsed.description,
        closures: [],
        reopenings: [],
        abandonments: [],
        probe: parsed.probe,
        params: parsed.params,
        policy: parsed.policy,
        status: { status: "pending", round: 1 },
      };
      const node = graph.add({
        title: parsed.title,
        attributes: { [workAttributes.item]: true, ...attributesFor(data) },
      });
      if (parsed.parent !== undefined) move(node.id, parsed.parent);
      for (const dependent of parsed.dependents) link(dependent, node.id, workRelations.dependsOn);
      return getGate(node.id);
    }, authority);
  }

  function getGate(id: string): Gate {
    const item = get(id);
    if (item.kind !== "gate") throw new Fault("work-gate", "Expected a gate");
    return item;
  }

  function applyGate(id: string, raw: GateCommand): GateTransition {
    const command = gateCommandSchema.parse(raw);
    return graph.atomic(() => {
      const gate = getGate(id);
      const transition = transitionGate(gate, command);
      if (transition.kind === "refused") return transition;
      const data = read(graph.show(id));
      if (data.kind !== "gate") throw new Fault("work-gate", "Expected a gate");
      data.status = transition.to;
      if (transition.to.status === "cleared" || transition.to.status === "dismissed") {
        data.closures.push(attribution(transition.to.by, transition.to.at));
      }
      graph.setAttributes(id, attributesFor(data));
      graph.update(id, {
        state:
          transition.to.status === "cleared" || transition.to.status === "dismissed"
            ? "closed"
            : "active",
      });
      ctx.emit(workGateChanged, { id, from: transition.from, to: transition.to });
      graph.afterCommit(() => {
        gateLifecycles.get(ctx)?.(id);
      });
      return transition;
    }, authority);
  }

  function reopen(id: string, reason: string, by?: string): WorkItem {
    text.parse(reason);
    return graph.atomic(() => {
      const item = get(id);
      if (item.state !== "closed") throw new Fault("work", "Only closed work can reopen");
      const data = read(graph.show(id));
      if (data.abandonments.length > 0)
        throw new Fault("work-abandonment", "Abandoned work is terminal; create follow-on work");
      if (data.kind === "gate")
        throw new Fault("work-gate", "Gates are updated only by gate record");
      data.reopenings.push({ ...attribution(by), reason });
      graph.update(id, {
        state: "active",
        attributes: attributesFor(data),
      });
      return get(id);
    }, authority);
  }

  function addResource(id: string, input: Omit<Resource, "id">): Resource {
    return graph.atomic(() => {
      const data = resourceOwner(id);
      const entry = { id: crypto.randomUUID(), ...resourceInput.parse(input) };
      data.resources.push(entry);
      save(id, data);
      return entry;
    }, authority);
  }

  function updateResource(
    id: string,
    resourceId: string,
    change: { name?: string | undefined; target?: string | undefined },
  ): Resource {
    if (change.name === undefined && change.target === undefined)
      throw new Fault("work-resource", "Supply a name or target to update");
    return graph.atomic(() => {
      const data = resourceOwner(id);
      const entry = ownResource(data, resourceId);
      if (change.name !== undefined) entry.name = text.parse(change.name);
      if (change.target !== undefined) entry.target = text.parse(change.target);
      save(id, data);
      return entry;
    }, authority);
  }

  function removeResource(id: string, resourceId: string): void {
    graph.atomic(() => {
      const data = resourceOwner(id);
      const entry = ownResource(data, resourceId);
      const deliveries = graph
        .all({
          where: q.eq(q.attr(workAttributes.purpose), "implementation"),
          includeArchived: true,
        })
        .filter((node) => {
          const task = read(node);
          return (
            task.kind === "task" &&
            task.purpose === "implementation" &&
            task.delivery.status === "recorded" &&
            task.delivery.resource.id === entry.id
          );
        });
      if (deliveries.length > 0)
        throw new Fault("work-resource", "A recorded delivery refers to this resource", {
          tasks: deliveries.map((node) => node.id),
        });
      data.resources = data.resources.filter((candidate) => candidate !== entry);
      save(id, data);
    }, authority);
  }

  function resourceOwner(id: string): Exclude<WorkData, { kind: "gate" }> {
    const data = read(graph.show(id));
    if (data.kind === "gate")
      throw new Fault("work-resource", "Resources belong to tasks and groups");
    return data;
  }

  function deliver(id: string, raw: DeliverInput | null, by?: string): Delivery {
    const input = raw === null ? null : deliverInput.parse(raw);
    return graph.atomic(() => {
      const data = implementationData(id);
      data.delivery =
        input === null
          ? { status: "pending" }
          : {
              status: "recorded",
              ...attribution(by),
              resource: deliveredResource(id, input.resource),
              revision: input.revision,
            };
      save(id, data);
      return deliveryView(data.delivery);
    }, authority);
  }

  function deliveredResource(id: string, selector: string): { item: string; id: string } {
    const available = resources(id);
    const exact = available.filter((entry) => entry.id === selector);
    const matches = exact.length > 0 ? exact : available.filter((entry) => entry.name === selector);
    const [found] = matches;
    if (found === undefined || matches.length > 1)
      throw new Fault(
        "work-resource",
        found === undefined
          ? `No resource ${selector} on this task or its groups; record it with work resource add`
          : `Several resources are named ${selector}; supply a resource ID`,
        { resources: (found === undefined ? available : matches).map((entry) => ({ ...entry })) },
      );
    return { item: found.source, id: found.id };
  }

  function deliveryView(delivery: StoredDelivery): Delivery {
    if (delivery.status !== "recorded") return delivery;
    const { item, id } = delivery.resource;
    return { ...delivery, resource: { ...ownResource(resourceOwner(item), id), source: item } };
  }

  function decide(id: string, raw: DecideInput | null, by?: string): Acceptance {
    const input = raw === null ? null : decideInput.parse(raw);
    return graph.atomic(() => {
      const data = implementationData(id);
      if (input === null) data.acceptance = { status: "pending" };
      else {
        const known = new Set(reviewsOf(id).map((review) => review.id));
        const unrelated = input.reviews.filter((review) => !known.has(review));
        if (unrelated.length > 0)
          throw new Fault("work-acceptance", "Cited reviews must have this task as their subject", {
            reviews: unrelated,
          });
        const { decision, rationale, reviews } = input;
        data.acceptance = { status: decision, ...attribution(by), rationale, reviews };
      }
      save(id, data);
      return data.acceptance;
    }, authority);
  }

  function assess(id: string, raw: AssessInput | null, by?: string): Assessment {
    const input = raw === null ? null : assessInput.parse(raw);
    return graph.atomic(() => {
      const data = taskData(id);
      if (data.purpose !== "review")
        throw new Fault("work-purpose", "Only a review records a verdict", {
          purpose: data.purpose,
        });
      if (input === null && graph.show(id).state === "closed")
        throw new Fault(
          "work-assessment",
          "Reopen the review before returning its verdict to pending",
        );
      data.assessment =
        input === null
          ? { status: "pending" }
          : { status: "recorded", ...attribution(by), ...input };
      save(id, data);
      return data.assessment;
    }, authority);
  }

  function implementationData(id: string) {
    const data = taskData(id);
    if (data.purpose !== "implementation")
      throw new Fault(
        "work-purpose",
        "Only an implementation has criteria, delivery and acceptance",
        { purpose: data.purpose },
      );
    return data;
  }

  function addCriterion(id: string, condition: string, by?: string): Criterion {
    return graph.atomic(() => {
      openTask(id);
      const data = implementationData(id);
      const criterion: StoredCriterion = {
        id: crypto.randomUUID(),
        condition: text.parse(condition),
        ...attribution(by),
        changes: [],
      };
      data.criteria.push(criterion);
      save(id, data);
      return criterionView(criterion);
    }, authority);
  }

  function resolveCriterion(
    id: string,
    criterionId: string,
    resolution: string,
    by?: string,
    correct = false,
  ): Criterion {
    return changeCriterion(id, criterionId, resolution, by, correct ? "correct" : "resolve");
  }

  function reopenCriterion(
    id: string,
    criterionId: string,
    reason: string,
    by?: string,
  ): Criterion {
    return changeCriterion(id, criterionId, reason, by, "reopen");
  }

  function changeCriterion(
    id: string,
    criterionId: string,
    value: string,
    by: string | undefined,
    operation: "resolve" | "correct" | "reopen",
  ): Criterion {
    return graph.atomic(() => {
      const data = operation === "correct" ? taskData(id) : openTask(id);
      const criterion = requireValue(
        data.criteria.find((entry) => entry.id === criterionId),
        "Unknown criterion",
      );
      const state = criterionView(criterion).state;
      if (
        (operation === "resolve" && state !== "open") ||
        (operation !== "resolve" && state !== "resolved")
      )
        throw new Fault(
          "criteria",
          operation === "resolve"
            ? "Criterion already resolved; use an explicit correction"
            : "Only resolved criteria can be corrected or reopened",
        );
      criterion.changes.push({
        ...attribution(by),
        kind: operation === "reopen" ? "reopened" : "resolved",
        text: text.parse(value),
      });
      save(id, data);
      return criterionView(criterion);
    }, authority);
  }

  function claim(id: string, assignee?: string, by?: string): Assignment {
    return graph.atomic(() => {
      const data = openTask(id);
      const owner = text.parse(requireValue(assignee, "Supply --assignee or caller identity"));
      const current = currentAssignment(data);
      if (current !== null) {
        if (current.assignee === owner) {
          ctx.emit(workAssignmentEstablished, { task: id, assignment: current });
          return current;
        }
        throw new Fault(
          "assigned",
          "Task already assigned; release its current assignment before handoff",
          { assignmentId: current.id, assignee: current.assignee },
        );
      }
      if (!ready(id)) throw new Fault("waiting", "Resolve prerequisites before claiming");
      const assignment = newAssignment(owner, by);
      data.assignments.push(assignment);
      save(id, data);
      ctx.emit(workAssignmentEstablished, { task: id, assignment });
      return assignment;
    }, authority);
  }

  function release(id: string, assignmentId: string, reason: string, by?: string): boolean {
    text.parse(assignmentId);
    text.parse(reason);
    return graph.atomic(() => {
      const data = taskData(id);
      const current = currentAssignment(data);
      if (current?.id !== assignmentId) return false;
      current.release = { ...attribution(by), reason };
      save(id, data);
      return true;
    }, authority);
  }

  function move(id: string, parent: string | null): void {
    graph.atomic(() => {
      get(id);
      const previous = parentOf(id);
      if (previous === parent) return;
      if (previous !== null) graph.disconnect(previous, id, workRelations.parentOf);
      if (parent !== null) {
        const group = get(parent);
        if (group.kind !== "group") throw new Fault("context", "Only groups can contain work");
        graph.connect(parent, id, workRelations.parentOf);
      }
    }, authority);
  }

  function link(from: string, to: string, relation: WorkLinkRelation): void {
    graph.atomic(() => {
      const source = get(from);
      if (source.kind === "gate")
        throw new Fault("work-gate", "Gates cannot have prerequisites or references");
      const target = graph.show(to);
      if (target.reference === null) get(to);
      graph.connect(
        from,
        to,
        relation,
        relation === workRelations.dependsOn && target.reference !== null
          ? { [dependencyAttributes.referenceKinds]: [...requiredReferenceKinds] }
          : {},
      );
    }, authority);
  }

  function unlink(from: string, to: string, relation: WorkLinkRelation): void {
    graph.atomic(() => {
      get(from);
      if (graph.show(to).reference === null) get(to);
      graph.disconnect(from, to, relation);
    }, authority);
  }

  function ready(id: string): boolean {
    return (
      graph.show(id).state === "active" &&
      outgoing(id, workRelations.dependsOn).every((target) => prerequisiteSatisfied(target))
    );
  }

  function prerequisiteSatisfied(id: string): boolean {
    const node = graph.show(id);
    if (node.reference !== null)
      return (
        isWorkReference(node) && node.reference.status === "current" && node.state === "closed"
      );
    read(node);
    return node.state === "closed";
  }

  function parentOf(id: string): string | null {
    return (
      graph.edges(id, workRelations.parentOf).find((edge) => edge.to_id === id)?.from_id ?? null
    );
  }

  function outgoing(id: string, relation: string): string[] {
    return graph
      .edges(id, relation)
      .filter((edge) => edge.from_id === id)
      .map((edge) => edge.to_id);
  }

  function taskData(id: string) {
    const data = read(graph.show(id));
    if (data.kind !== "task") throw new Fault("work", "Only tasks are actionable");
    return data;
  }

  function openTask(id: string) {
    const data = taskData(id);
    if (graph.show(id).state !== "active")
      throw new Fault("work", "Reopen the task before changing its criteria or assignment");
    return data;
  }

  function save(id: string, data: WorkData): void {
    graph.setAttributes(id, attributesFor(data));
  }

  function attribution(by?: string, at = new Date(ctx.clock.now()).toISOString()) {
    const actor = text.parse(requireValue(by, "Supply --by or caller identity"));
    ctx.emit(identityRetentionRequested, { holder: actor });
    return { by: actor, at };
  }

  function newAssignment(assignee: string, by?: string): Assignment {
    const owner = text.parse(assignee);
    const assigned = attribution(by);
    if (owner !== assigned.by) ctx.emit(identityRetentionRequested, { holder: owner });
    return { id: crypto.randomUUID(), assignee: owner, ...assigned, release: null };
  }

  function releaseCurrent(data: TaskData, reason: string, by?: string): void {
    const current = currentAssignment(data);
    if (current !== null) current.release = { ...attribution(by), reason };
  }

  const store: WorkStore = {
    validateTaskRepos,
    resources,
    addResource,
    updateResource,
    removeResource,
    deliver,
    decide,
    assess,
    create,
    get,
    update,
    inspect,
    summary,
    list,
    tree,
    graph: topologyGraph,
    icebox,
    close,
    abandon,
    gates: { create: createGate, apply: applyGate, get: getGate },
    reopen,
    addCriterion,
    resolveCriterion,
    reopenCriterion,
    claim,
    release,
    move,
    link,
    unlink,
  };
  stores.set(graph, store);
  return store;
}

export type CriteriaHolder =
  | Pick<Implementation, "acceptanceCriteria">
  | Pick<Review, "historicalCriteria">;

/** A task's criteria under the field its purpose exposes; absent when only history could hold any. */
export function taskCriteria(task: CriteriaHolder): {
  acceptanceCriteria?: Criterion[];
  historicalCriteria?: Criterion[];
} {
  if ("acceptanceCriteria" in task) return { acceptanceCriteria: task.acceptanceCriteria };
  return task.historicalCriteria.length > 0 ? { historicalCriteria: task.historicalCriteria } : {};
}

// -- Storage and invariant enforcement --

function assertHistoricalRepos(graph: Graph, catalog: ReadonlySet<string>): void {
  const tasks = graph.all({ where: ownedTask }).filter((node) => node.reference === null);
  const taskIds = new Set(tasks.map(({ id }) => id));
  // Graph predicates treat an explicit JSON null as absent. Check row ownership even for nulls.
  const rows = graph.db.query<{ node_id: string }, [string]>(sql`
    SELECT node_id
    FROM attributes
    WHERE key = ?
    ORDER BY node_id
  `);
  for (const { node_id: id } of rows.all(workAttributes.repos)) {
    if (!taskIds.has(id))
      throw new Fault(
        "work-repos",
        `Node ${id} is not an owned task. Remove ${workAttributes.repos} from it offline before enabling Work repositories.`,
        { id, attribute: workAttributes.repos },
      );
  }
  for (const { id, attributes } of tasks) {
    const issue = historicalRepoIssue(attributes[workAttributes.repos], catalog);
    if (issue !== undefined)
      throw new Fault(
        "work-repos",
        `Task ${id} has invalid ${workAttributes.repos}: ${issue}. Attribute its repositories offline before enabling Work repositories.`,
        { id, attribute: workAttributes.repos },
      );
  }
}

function historicalRepoIssue(raw: unknown, catalog: ReadonlySet<string>): string | undefined {
  if (raw === undefined) return "missing or archived";
  const parsed = repoKeysSchema.safeParse(raw);
  if (!parsed.success || parsed.data.length === 0) return "expected a nonempty string array";
  let previous: string | undefined;
  for (const key of parsed.data) {
    if (!catalog.has(key)) return `unknown repository key ${JSON.stringify(key)}`;
    if (previous !== undefined && key <= previous) return "keys must be unique and sorted";
    previous = key;
  }
  return undefined;
}

function storedRepos(node: Node): string[] {
  return repoKeysSchema.parse(node.attributes[workAttributes.repos]);
}

function repoFields(repos: string[] | undefined): { repos?: string[] } {
  return repos === undefined ? {} : { repos };
}

function ownedWorkKind(node: Node, kind: "task" | "group"): boolean {
  return (
    node.reference === null &&
    node.attributes[workAttributes.item] === true &&
    node.attributes[workAttributes.kind] === kind
  );
}

/** Propagate each key up the containment tree once per group, regardless of task state. */
function groupRepoIndex(
  nodes: readonly Node[],
  parents: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const groups = new Map<string, Set<string>>();
  for (const node of nodes) if (ownedWorkKind(node, "group")) groups.set(node.id, new Set());
  for (const node of nodes) {
    if (!ownedWorkKind(node, "task")) continue;
    for (const key of storedRepos(node)) {
      let parent = parents.get(node.id);
      while (parent !== undefined) {
        const keys = groups.get(parent);
        if (keys === undefined || keys.has(key)) break;
        keys.add(key);
        parent = parents.get(parent);
      }
    }
  }
  return new Map([...groups].map(([id, keys]) => [id, [...keys].toSorted()]));
}

function read(node: Node): WorkData {
  if (node.reference !== null)
    throw new Fault(
      "reference-read-only",
      "This work is owned by another lake; run the operation in its workspace",
      { id: node.id, ...node.reference },
    );
  if (node.attributes[workAttributes.item] !== true)
    throw new Fault("work", `Expected task or group: ${node.id}`);
  const attributes = node.attributes;
  return workDataSchema.parse({
    kind: attributes[workAttributes.kind],
    purpose: attributes[workAttributes.purpose],
    creator: attributes[workAttributes.creator],
    resources: attributes[workAttributes.resources],
    delivery: attributes[workAttributes.delivery],
    acceptance: attributes[workAttributes.acceptance],
    assessment: attributes[workAttributes.assessment],
    description: attributes[workAttributes.description],
    closures: attributes[workAttributes.closures],
    reopenings: attributes[workAttributes.reopenings],
    abandonments: attributes[workAttributes.abandonments],
    notes: attributes[workAttributes.notes] ?? null,
    findings: attributes[workAttributes.findings],
    audience: attributes[workAttributes.audience],
    origin: attributes[workAttributes.origin],
    priority: attributes[workAttributes.priority],
    iced: attributes[workAttributes.iced],
    complexity: attributes[workAttributes.complexity],
    scale: attributes[workAttributes.scale],
    precedent: attributes[workAttributes.precedent],
    probe: attributes[workAttributes.probe],
    params: attributes[workAttributes.params],
    policy: attributes[workAttributes.policy],
    status: attributes[workAttributes.status],
    criteria: attributes[workAttributes.criteria],
    assignments: attributes[workAttributes.assignments],
  });
}

function isWorkReference(node: Node): boolean {
  const reference = node.reference;
  return reference !== null && requiredReferenceKinds.some((kind) => kind === reference.kind);
}

function attributesFor(data: WorkData): Attributes {
  const common = {
    [workAttributes.kind]: data.kind,
    [workAttributes.description]: data.description,
    [workAttributes.closures]: data.closures,
    [workAttributes.reopenings]: data.reopenings,
    [workAttributes.abandonments]: data.abandonments,
  };
  if (data.kind === "gate")
    return {
      ...common,
      [workAttributes.probe]: data.probe,
      [workAttributes.params]: data.params,
      [workAttributes.policy]: data.policy,
      [workAttributes.status]: jsonSchema.parse(data.status),
    };
  const context = {
    ...common,
    [workAttributes.creator]: data.creator,
    [workAttributes.resources]: data.resources,
  };
  if (data.kind === "group") return context;
  return {
    ...context,
    [workAttributes.purpose]: data.purpose,
    ...(data.purpose === "implementation"
      ? { [workAttributes.delivery]: data.delivery, [workAttributes.acceptance]: data.acceptance }
      : {}),
    ...(data.purpose === "review" ? { [workAttributes.assessment]: data.assessment } : {}),
    ...(data.purpose === "exploration" && data.findings !== undefined
      ? { [workAttributes.findings]: data.findings }
      : {}),
    [workAttributes.audience]: data.audience,
    [workAttributes.origin]: data.origin,
    [workAttributes.priority]: data.priority,
    ...(data.complexity === undefined ? {} : { [workAttributes.complexity]: data.complexity }),
    ...(data.scale === undefined ? {} : { [workAttributes.scale]: data.scale }),
    ...(data.precedent === undefined ? {} : { [workAttributes.precedent]: data.precedent }),
    [workAttributes.criteria]: data.criteria,
    [workAttributes.assignments]: data.assignments,
  };
}

/** Merge-patch deletions for facts that a task's purpose does not have. */
function inapplicableAttributes(data: WorkData): Attributes {
  if (data.kind !== "task") return {};
  return {
    ...(data.purpose === "implementation"
      ? {}
      : { [workAttributes.delivery]: null, [workAttributes.acceptance]: null }),
    ...(data.purpose === "review" ? {} : { [workAttributes.assessment]: null }),
    // Deleted unless attributesFor writes it, so cleared findings leave no row.
    [workAttributes.findings]: null,
  };
}

type PurposelessTask = Omit<TaskData, "purpose">;

/** New work starts pending; classifying an older record cannot claim its results are awaited. */
function withPurpose(
  task: PurposelessTask,
  purpose: NonNullable<UpdateItem["purpose"]>,
  status: "pending" | "not-recorded",
): TaskData {
  return match(purpose)
    .returnType<TaskData>()
    .with("exploration", (value) => ({ ...task, purpose: value }))
    .with("implementation", (value) => ({
      ...task,
      purpose: value,
      delivery: { status },
      acceptance: { status },
    }))
    .with("review", (value) => ({ ...task, purpose: value, assessment: { status } }))
    .exhaustive();
}

function ownResource(data: { resources: Resource[] }, id: string): Resource {
  return requireValue(
    data.resources.find((entry) => entry.id === id),
    `Unknown resource: ${id}`,
  );
}

function resourceText(entry: Resource): string[] {
  return [entry.name, entry.target];
}

/** Summary fields for whichever assessments are set; unset ones stay absent. Paths are only in show. */
function assessed(task: {
  complexity?: TaskData["complexity"] | null;
  scale?: TaskData["scale"] | null;
  precedent?: TaskData["precedent"] | null;
}) {
  return {
    ...(task.complexity === undefined || task.complexity === null
      ? {}
      : { complexity: task.complexity }),
    ...(task.scale === undefined || task.scale === null ? {} : { scale: task.scale }),
    ...(task.precedent === undefined || task.precedent === null
      ? {}
      : { precedentCount: task.precedent.length }),
  };
}

function criterionView(criterion: StoredCriterion): Criterion {
  const latest = criterion.changes.at(-1);
  const condition = { id: criterion.id, condition: criterion.condition };
  return latest?.kind === "resolved"
    ? {
        ...condition,
        state: "resolved",
        resolution: { text: latest.text, by: latest.by, at: latest.at },
      }
    : { ...condition, state: "open", resolution: null };
}

function currentAssignment(data: TaskData): Assignment | null {
  const latest = data.assignments.at(-1);
  return latest?.release === null ? latest : null;
}

function page<T>(items: T[], limit: number, offset: number): Page<T> {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

function assertClosedTasks(graph: Graph, id: string): void {
  const pending = graph
    .subgraph(id)
    .nodes.filter(
      (node) =>
        node.attributes[workAttributes.item] === true &&
        read(node).kind === "task" &&
        node.state !== "closed",
    );
  if (pending.length > 0)
    throw new Fault("group-open", "Close all contained tasks before closing the group", {
      tasks: pending.map(({ id: taskId }) => taskId),
    });
}

function protect(graph: Graph, changes: readonly Mutation[], token: symbol | undefined): void {
  for (const change of changes) {
    if (change.kind === "node") {
      const { before, after } = change;
      const keys = new Set(
        [...Object.keys(before?.attributes ?? {}), ...Object.keys(after?.attributes ?? {})].filter(
          (key) => key.startsWith(workNamespace),
        ),
      );
      if (keys.size === 0) continue;
      if (after === null)
        throw new Fault(
          "work-history",
          "Work records are retained; close them instead of deleting",
        );
      const hot = graph.show(after.id, { includeArchived: false });
      for (const key of keys) {
        if (after.attributes[key] !== undefined && hot.attributes[key] === undefined)
          throw new Fault("work-history", "Work evidence cannot be archived");
        if (
          token !== authority &&
          (Object.hasOwn(before?.attributes ?? {}, key) !== Object.hasOwn(after.attributes, key) ||
            canonical(before?.attributes[key] ?? null) !== canonical(after.attributes[key] ?? null))
        )
          throw new Fault("work-guard", "Work fields require the Work API");
      }
      if (
        token !== authority &&
        (before === null || before.state !== after.state || before.title !== after.title)
      )
        throw new Fault("work-guard", "Work lifecycle and title require the Work API");
      if (after.state === "replaced")
        throw new Fault("work-history", "Preserve completed scope; create follow-on work instead");
      const data = read(after);
      if (data.kind === "group" && graph.show(after.id).state === "closed")
        assertClosedTasks(graph, after.id);
      if (data.kind === "task" && graph.show(after.id).state === "active")
        assertOpenAncestors(graph, after.id);
      continue;
    }
    const edge = change.after ?? change.before;
    if (edge === null || !workRelationLabels.includes(edge.relation)) continue;
    if (edge.relation === workRelations.reviews) {
      if (token !== authority)
        throw new Fault("work-guard", "Review subjects require the Work API");
      continue;
    }
    const from = graph.all({ where: q.eq("id", edge.from_id), includeArchived: true })[0];
    const to = graph.all({ where: q.eq("id", edge.to_id), includeArchived: true })[0];
    if (
      from?.attributes[workAttributes.item] !== true &&
      to?.attributes[workAttributes.item] !== true
    )
      continue;
    if (
      (from !== undefined && from.reference !== null) ||
      (to !== undefined && to.reference !== null)
    ) {
      if (change.after === null) continue;
      if (
        from?.attributes[workAttributes.item] === true &&
        to !== undefined &&
        to.reference !== null &&
        edge.relation !== workRelations.parentOf
      ) {
        read(from);
        if (edge.relation === workRelations.dependsOn && !isWorkReference(to))
          throw new Fault(
            "work-links",
            "Work prerequisites must reference a source-verified task or group",
          );
        if (
          edge.relation === workRelations.dependsOn &&
          !requiredReferenceKindsSchema.safeParse(
            edge.attributes[dependencyAttributes.referenceKinds],
          ).success
        )
          throw new Fault(
            "work-links",
            "Remote Work prerequisites require the Work projection constraint; use work link",
            { field: dependencyAttributes.referenceKinds, expected: [...requiredReferenceKinds] },
          );
        continue;
      }
      throw new Fault(
        "work-links",
        "References can be prerequisite or reference targets, never local work or context",
      );
    }
    if (change.after === null) continue;
    if (
      from === undefined ||
      to === undefined ||
      from.attributes[workAttributes.item] !== true ||
      to.attributes[workAttributes.item] !== true
    )
      throw new Fault("work-links", "Work relationships connect tasks and groups only");
    read(from);
    read(to);
    if (edge.relation === workRelations.parentOf) {
      if (read(from).kind !== "group")
        throw new Fault("context", "Only groups can contain work; tasks are leaves");
      const parents = graph
        .edges(to.id, workRelations.parentOf)
        .filter((candidate) => candidate.to_id === to.id);
      if (parents.length > 1)
        throw new Fault(
          "context",
          "Work has at most one contextual parent; use references for other connections",
        );
      for (const node of graph.subgraph(to.id).nodes) {
        if (
          node.attributes[workAttributes.item] === true &&
          read(node).kind === "task" &&
          node.state === "active"
        )
          assertOpenAncestors(graph, node.id);
      }
    }
  }
}

function assertOpenAncestors(graph: Graph, id: string): void {
  let parent = graph.edges(id, workRelations.parentOf).find((edge) => edge.to_id === id)?.from_id;
  while (parent !== undefined) {
    const node = graph.show(parent);
    if (node.state === "closed")
      throw new Fault("context", "Reopen containing groups before introducing open tasks");
    parent = graph
      .edges(node.id, workRelations.parentOf)
      .find((edge) => edge.to_id === node.id)?.from_id;
  }
}

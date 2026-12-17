import type { Json, Reference } from "@botlake/core";

export type JsonObject = Record<string, Json>;

import type {
  Acceptance,
  Assessment,
  DeliveryRevision,
  Purpose,
  Verdict,
  WorkLinkRelation,
} from "./node-model.ts";

export interface Attribution {
  /** Identity responsible for the recorded change. */
  by: string;
  /** ISO timestamp from the lake clock. */
  at: string;
}

export interface CriterionChange extends Attribution {
  /** Explicit resolution or correction that restores an open condition. */
  kind: "resolved" | "reopened";
  /** Assessment, correction, or reason the condition is no longer needed. */
  text: string;
}

export type Criterion = {
  /** Stable identity within the task. */
  id: string;
  /** Original condition, never rewritten or removed. */
  condition: string;
} & (
  | { state: "open"; resolution: null }
  | { state: "resolved"; resolution: Attribution & { text: string } }
);

export interface Assignment extends Attribution {
  /** Generation used to fence delayed release and heartbeat observations. */
  id: string;
  /** Responsible participant; assignment is not execution evidence. */
  assignee: string;
  /** Retained release attribution; null while this assignment is current. */
  release: (Attribution & { reason: string }) | null;
}

interface ItemBase {
  /** Stable graph identity. */
  id: string;
  /** Short label for work or context. */
  title: string;
  /** Local brief; group briefs are inherited through context reads. */
  description: string;
  /** Outstanding or settled, independently of readiness or outcome. */
  state: "open" | "closed";
  /** Optimistic concurrency token for editing the brief. */
  revision: number;
  /** Most recent closure actor, null while open. */
  closedBy: string | null;
  /** Most recent closure time, null while open. */
  closedAt: string | null;
}

/** Creation time is always known; older records may have no attributable creator. */
export type Creation = { at: string } & (
  | { status: "recorded"; by: string }
  | { status: "not-recorded" }
);

/** Named location of work. It implies neither ownership nor permission to delete. */
export interface Resource {
  /** Stable entry ID, retained when its name or target changes. */
  id: string;
  /** Conventional but open name; several resources may share one. */
  name: string;
  /** URL, local path or repository-qualified branch. */
  target: string;
}

/** Resource as it applies to one item, naming the task or group that records it. */
export interface SourcedResource extends Resource {
  /** Recording item: this item itself, or a containing group. */
  source: string;
}

/** Current delivery. The recorded revision does not preserve the Git objects it names. */
export type Delivery =
  | { status: "pending" }
  | { status: "not-recorded" }
  | (Attribution & {
      status: "recorded";
      /** Resource this revision belongs to, or the evidence for an unversioned result. */
      resource: SourcedResource;
      revision: DeliveryRevision;
    });

interface TaskBase extends ItemBase {
  /** Actionable leaf work. */
  kind: "task";
  /** Attributed creation. */
  created: Creation;
  /** Resources recorded on this task, excluding inherited ones. */
  resources: Resource[];
  /** Hidden from normal listings; independent of lifecycle and readiness. */
  iced: boolean;
  /** Explicit nonempty membership; absent when repositories are not configured. */
  repos?: string[];
  /** Current responsible identity, or none. */
  assignee: string | null;
  /** Current reservation and its fencing token. */
  assignment: Assignment | null;
  /** Participation mode; not an approval verdict. */
  audience: "AFK" | "HITL";
  /** Expected work versus an interruption, independently of urgency. */
  origin: "planned" | "unplanned";
  /** P0 is immediate attention; P4 is lowest urgency. */
  priority: "P0" | "P1" | "P2" | "P3" | "P4";
  /** How hard the task is for the agent doing it, after counting what it can copy; null is unassessed. */
  complexity: "low" | "medium" | "high" | null;
  /** How much there is to do regardless of difficulty; null is unassessed. */
  scale: "small" | "medium" | "large" | null;
  /** Files to copy as `path` or `path:line`; empty means none were found, null is unassessed. */
  precedent: string[] | null;
}

/** Criteria authored before the task was classified; still resolved before closure. */
interface RetainsCriteria {
  historicalCriteria: Criterion[];
}

/** Resolves uncertainty; the question is in the description. */
export interface Exploration extends TaskBase, RetainsCriteria {
  purpose: "exploration";
  /** Answer to the question with its references; null until recorded. */
  findings: string | null;
}

/** Carries out a change: code, merge, release or operations. */
export interface Implementation extends TaskBase {
  purpose: "implementation";
  /** Preserved conditions and their current assessments. */
  acceptanceCriteria: Criterion[];
  /** Current delivered revision, not a ledger. */
  delivery: Delivery;
  /** Decision about the delivery, separate from review verdicts and closure. */
  acceptance: Acceptance;
}

/** Assesses another task, whose criteria, delivery and resources are read there. */
export interface Review extends TaskBase, RetainsCriteria {
  purpose: "review";
  /** Task under review; this relationship does not affect readiness. */
  subject: string;
  /** Recorded verdict; closing the review asserts only that assessment finished. */
  assessment: Assessment;
}

/** Task created before purposes existed and not yet deliberately classified. */
export interface UnclassifiedTask extends TaskBase {
  purpose: "not-recorded";
  acceptanceCriteria: Criterion[];
}

export type Task = Exploration | Implementation | Review | UnclassifiedTask;

/** Task fields that start unassessed and can be returned to that state. */
type TaskAssessment = "complexity" | "scale" | "precedent";

export interface Group extends ItemBase {
  /** Non-assignable context containing groups and tasks. */
  kind: "group";
  /** Attributed creation. */
  created: Creation;
  /** Resources shared with every contained item. */
  resources: Resource[];
  /** Hidden from normal listings; members keep their own value. */
  iced: boolean;
  /** Union across all descendant tasks; absent when repositories are not configured. */
  repos?: string[];
}

export interface GatePolicy {
  everyMs: number;
  maxAttempts: number;
  timeoutMs: number;
}

interface GateAttempt {
  at: string;
  outcome: "failed" | "errored";
  message: string;
  evidence?: JsonObject | undefined;
}

export type GateStatus =
  | { status: "pending"; round: number }
  | { status: "waiting"; round: number; attempts: number; last: GateAttempt; nextAt: string }
  | { status: "exhausted"; round: number; attempts: number; last: GateAttempt }
  | {
      status: "cleared";
      at: string;
      by: string;
      via: "probe" | "actor";
      message: string;
      evidence?: JsonObject | undefined;
    }
  | { status: "dismissed"; at: string; by: string; reason: string };

export type GateCommand =
  | {
      type: "attempt";
      round: number;
      attempt: number;
      at: string;
      by: string;
      result:
        | { outcome: "passed"; message: string; evidence?: JsonObject | undefined }
        | GateAttempt;
    }
  | { type: "retry"; at: string; by: string; reason: string }
  | { type: "clear"; at: string; by: string; message: string }
  | { type: "dismiss"; at: string; by: string; reason: string };

export type GateTransition =
  | { kind: "moved"; from: GateStatus; to: GateStatus }
  | { kind: "refused"; code: "closed" | "stale"; message: string };

export interface Gate extends ItemBase {
  kind: "gate";
  probe: string;
  params: JsonObject;
  policy: GatePolicy;
  status: GateStatus;
}

export type WorkItem = Task | Group | Gate;

interface CreateBase {
  /** Short label for work or context. */
  title: string;
  /** Optional local brief. */
  description?: string | undefined;
  /** Contextual home; only a group may be a parent. */
  parent?: string | undefined;
  /** Named locations recorded with the item. */
  resources?: Omit<Resource, "id">[] | undefined;
  /** Direct prerequisite task/group identities. */
  prerequisites?: string[] | undefined;
  /** Existing items that will depend on this one, such as a review's implementation. */
  dependents?: string[] | undefined;
  /** Creator; the CLI defaults it to the invocation caller. */
  by: string;
}

interface CreateTask extends CreateBase {
  kind: "task";
  /** Required when repositories are configured; otherwise forbidden. */
  repos?: readonly string[] | undefined;
  assignee?: string | undefined;
  audience?: Task["audience"] | undefined;
  origin?: Task["origin"] | undefined;
  priority?: Task["priority"] | undefined;
  complexity?: NonNullable<Task["complexity"]> | undefined;
  scale?: NonNullable<Task["scale"]> | undefined;
  precedent?: string[] | undefined;
}

export type CreateItem =
  | (CreateBase & { kind: "group" })
  | (CreateTask & { purpose: "exploration"; findings?: string | undefined })
  | (CreateTask & { purpose: "implementation"; acceptanceCriteria?: string[] | undefined })
  | (CreateTask & { purpose: "review"; subject: string });

export interface UpdateItem {
  title?: string | undefined;
  description?: string | undefined;
  /** Replaces an exploration's findings; "" removes them. */
  findings?: string | undefined;
  /** Classify an older task or correct a purpose; criteria are always retained. */
  purpose?: Exclude<Purpose, "not-recorded"> | undefined;
  /** Subject of a review; required when the task becomes one. */
  subject?: string | undefined;
  audience?: Task["audience"] | undefined;
  origin?: Task["origin"] | undefined;
  priority?: Task["priority"] | undefined;
  complexity?: NonNullable<Task["complexity"]> | undefined;
  scale?: NonNullable<Task["scale"]> | undefined;
  /** Replaces the whole list. */
  precedent?: string[] | undefined;
  /** Replaces all repository memberships on a task, including closed tasks. */
  repos?: readonly string[] | undefined;
  /** Returns these fields to unassessed. */
  clear?: TaskAssessment[] | undefined;
  expectedRevision?: number | undefined;
}

/** Delivered revision together with the resource it belongs to. */
export interface DeliverInput {
  /** Own or inherited resource ID, or a name matching exactly one of them. */
  resource: string;
  revision: DeliveryRevision;
}

export interface DecideInput {
  decision: "accepted" | "rejected";
  /** Why this delivery is accepted or rejected. */
  rationale: string;
  /** Reviews of this task that informed the decision. */
  reviews?: string[] | undefined;
}

export interface AssessInput {
  verdict: Verdict;
  /** Why the subject earns this verdict. */
  rationale: string;
}

interface SummaryBase {
  id: string;
  title: string;
  /** Null for groups, gates and references, which have no purpose of their own. */
  purpose: Purpose | null;
  state: "open" | "closed";
  ready: boolean;
  assignee: string | null;
  audience: Task["audience"] | null;
  origin: Task["origin"] | null;
  priority: Task["priority"] | null;
  /** Assessment fields are present only once set. */
  complexity?: NonNullable<Task["complexity"]>;
  scale?: NonNullable<Task["scale"]>;
  /** Entries in the precedent list: 0 means none were found; absent means unassessed. */
  precedentCount?: number;
  /** Present on local tasks and groups; absent for gates and references. */
  iced?: boolean;
  parent: string | null;
}

export type WorkSummary = SummaryBase &
  (
    | {
        kind: "task" | "group" | "gate";
        /** Explicit task membership or derived group union; absent for gates and disabled lakes. */
        repos?: string[];
        gate: Pick<Gate, "probe" | "status"> | null;
      }
    | {
        /** Observed endpoint owned by another lake, never locally actionable. */
        kind: "reference";
        /** Source identity, revision and current observation availability. */
        reference: Reference;
      }
  );

export interface ListOptions {
  view?: "all" | "ready" | "available" | "assigned" | "waiting" | "human" | undefined;
  state?: "open" | "closed" | "all" | undefined;
  kind?: "task" | "group" | "gate" | undefined;
  purpose?: Purpose | undefined;
  /** Text in a resource name or target, including resources inherited from groups. */
  resource?: string | undefined;
  /** Match any supplied repository key. */
  repos?: readonly string[] | undefined;
  assignee?: string | undefined;
  origin?: Task["origin"] | undefined;
  audience?: Task["audience"] | undefined;
  complexity?: NonNullable<Task["complexity"]> | undefined;
  scale?: NonNullable<Task["scale"]> | undefined;
  search?: string | undefined;
  parent?: string | undefined;
  /** Also match iced tasks and groups, which are otherwise hidden. */
  includeIced?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface Page<T> {
  items: T[];
  total: number;
  nextOffset: number | null;
}

export interface WorkTopologyOptions {
  /** Optional work item anchoring the projection. */
  id?: string | undefined;
  /** Included lifecycle state; defaults to open. */
  state?: "open" | "closed" | "all" | undefined;
  /** Match any supplied repository key. */
  repos?: readonly string[] | undefined;
  /** Also show iced tasks and groups; explicit roots and ancestor context always show. */
  includeIced?: boolean | undefined;
  /** Return identity, title, state, iced and applicable repository membership when true. */
  lean?: boolean | undefined;
  /** Include local descriptions on non-lean nodes. */
  showDescription?: boolean | undefined;
  /** Include task acceptance criteria on non-lean nodes. */
  showCriteria?: boolean | undefined;
}

export interface WorkTreeOptions extends WorkTopologyOptions {}

export interface WorkGraphOptions extends WorkTopologyOptions {
  /** Relationship traversal from the root; requires id. */
  direction?: "prerequisites" | "dependents" | undefined;
}

export type WorkTopologyNode =
  | (Pick<WorkSummary, "id" | "title" | "state" | "iced"> & { repos?: string[] })
  | (Pick<WorkSummary, "id" | "title" | "state"> & {
      /** Remote endpoint marker retained even in lean graph output. */
      kind: "reference";
      /** Provenance and freshness of the observed endpoint. */
      reference: Reference;
    })
  | (WorkSummary & {
      description?: string | undefined;
      acceptanceCriteria?: Criterion[] | undefined;
      historicalCriteria?: Criterion[] | undefined;
    });

export interface WorkTopology {
  /** Projection kind. */
  view: "tree" | "graph";
  /** Explicit projection root, or null for a forest. */
  root: string | null;
  /** Visible entry points in deterministic order. */
  roots: string[];
  /** Edge traversal or containment direction. */
  direction: "children" | "prerequisites" | "dependents";
  /** Visible work items in deterministic order. */
  nodes: WorkTopologyNode[];
  /** Visible canonical relationships. */
  edges: { from: string; to: string; relation: "parent-of" | "depends-on" }[];
  /** Nonmatching ancestors retained to connect a tree. */
  context: string[];
  /** Weak graph components or tree containment families. */
  components: string[][];
  /** Scoped relationships crossing the visible projection. */
  omittedLinks: number;
}

export interface AbandonmentResult {
  /** Original terminal attribution, retained unchanged on retries. */
  abandonment: Attribution & { reason: string };
  /** Requested work item after terminal closure. */
  item: WorkItem;
  /** Open tasks closed without resolving their criteria. */
  tasks: string[];
  /** Open gates terminally dismissed. */
  gates: string[];
  /** Open groups closed after their descendants. */
  groups: string[];
}

/** Everyone recorded on an item, with an Identity record where one exists. */
export type Participant = {
  name: string;
  /** Distinct recorded parts, in order of first appearance; not current responsibility. */
  roles: string[];
} & ({ kind: "identity"; nodeId: string } | { kind: "named" });

/** Review of an item, for reading outcomes before acting on them. */
export interface ReviewSummary {
  id: string;
  title: string;
  state: "open" | "closed";
  iced: boolean;
  assignee: string | null;
  assessment: Assessment;
}

export interface IceboxResult {
  id: string;
  /** Requested visibility, now held by the target and its current task and group descendants. */
  iced: boolean;
  /** Records written; 0 when all already matched. */
  changed: number;
}

/** Current facts of a review's subject, read from the subject rather than copied. */
export interface ReviewSubject {
  item: Exploration | Implementation | UnclassifiedTask;
  resources: SourcedResource[];
}

/** Read-only text kept from before purpose-specific records; never evidence of a decision. */
export type HistoricalNote =
  /** A task's retained `work/notes`. */
  | { source: "work"; text: string }
  /** A generic note node attached to the record; `node show ID` has its provenance. */
  | { source: "graph"; id: string; at: string; text: string };

export interface WorkDetail {
  item: WorkItem;
  context: Group[];
  /** Own resources, then those inherited from the nearest group outwards. */
  resources: SourcedResource[];
  /** Subject facts when the item is a review. */
  subject: ReviewSubject | null;
  /** Reviews whose subject is this item. */
  reviews: ReviewSummary[];
  participants: Participant[];
  prerequisites: WorkSummary[];
  references: WorkSummary[];
  members: Page<WorkSummary>;
  ready: boolean;
  history?:
    | {
        /** Retained Work text first, then attached note nodes oldest first. */
        notes: HistoricalNote[];
        assignments: Assignment[];
        criteria: { id: string; changes: CriterionChange[] }[];
        closures: Attribution[];
        reopenings: (Attribution & { reason: string })[];
        abandonments: (Attribution & { reason: string })[];
      }
    | undefined;
}

export interface WorkStore {
  /** Validate and canonicalize task membership without writing; undefined only when disabled. */
  validateTaskRepos(repos: readonly string[] | undefined): string[] | undefined;
  create(input: CreateItem): WorkItem;
  get(id: string): WorkItem;
  update(id: string, input: UpdateItem): WorkItem;
  inspect(id: string, options?: { history?: boolean; limit?: number; offset?: number }): WorkDetail;
  summary(id: string): WorkSummary;
  list(options?: ListOptions): Page<WorkSummary>;
  tree(options?: WorkTreeOptions): WorkTopology;
  graph(options?: WorkGraphOptions): WorkTopology;
  /** Own and inherited resources with the item recording each. */
  resources(id: string): SourcedResource[];
  addResource(id: string, resource: Omit<Resource, "id">): Resource;
  updateResource(
    id: string,
    resource: string,
    change: { name?: string | undefined; target?: string | undefined },
  ): Resource;
  removeResource(id: string, resource: string): void;
  /** Record the current delivery, or null to return it to pending. */
  deliver(id: string, input: DeliverInput | null, by?: string): Delivery;
  /** Record the acceptance decision, or null to return it to pending. */
  decide(id: string, input: DecideInput | null, by?: string): Acceptance;
  /** Record the review verdict, or null to return it to pending. */
  assess(id: string, input: AssessInput | null, by?: string): Assessment;
  icebox(id: string, iced: boolean): IceboxResult;
  close(id: string, by?: string): WorkItem;
  abandon(id: string, reason: string, by?: string): AbandonmentResult;
  gates: {
    create(input: {
      title: string;
      description?: string;
      parent?: string;
      probe: string;
      params: JsonObject;
      policy: GatePolicy;
      dependents?: string[];
      by: string;
    }): Gate;
    apply(id: string, command: GateCommand): GateTransition;
    get(id: string): Gate;
  };
  reopen(id: string, reason: string, by?: string): WorkItem;
  addCriterion(id: string, condition: string, by?: string): Criterion;
  resolveCriterion(
    id: string,
    criterion: string,
    text: string,
    by?: string,
    correct?: boolean,
  ): Criterion;
  reopenCriterion(id: string, criterion: string, reason: string, by?: string): Criterion;
  claim(id: string, assignee?: string, by?: string): Assignment;
  release(id: string, assignmentId: string, reason: string, by?: string): boolean;
  move(id: string, parent: string | null): void;
  link(from: string, to: string, relation: WorkLinkRelation): void;
  unlink(from: string, to: string, relation: WorkLinkRelation): void;
}

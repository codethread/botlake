import { z } from "zod";

/** Work node attribute keys. */
export const workAttributes = {
  /** Marks a task or context group. */
  item: "work/item",
  /** Task or context group. */
  kind: "work/kind",
  /** Intended result of a task, or not-recorded for records older than typed Work. */
  purpose: "work/purpose",
  /** Actor who created a task or group, or an explicit not-recorded state. */
  creator: "work/creator",
  /** Named locations of a task or group; they imply neither ownership nor cleanup. */
  resources: "work/resources",
  /** Current delivered revision of an implementation. */
  delivery: "work/delivery",
  /** Attributed decision about an implementation's delivery. */
  acceptance: "work/acceptance",
  /** Attributed verdict of a review. */
  assessment: "work/assessment",
  /** Local brief, inherited by descendants of a group. */
  description: "work/description",
  /** An exploration's findings. Absent until recorded; no other purpose or kind has it. */
  findings: "work/findings",
  /** Retained read-only task text from before findings; never written. */
  notes: "work/notes",
  /** Participation mode for a task. */
  audience: "work/audience",
  /** Planned work or an interruption. */
  origin: "work/origin",
  /** Task urgency from P0 through P4. */
  priority: "work/priority",
  /** Hidden from normal listings. Stored only as true; absent means false. Never on gates. */
  iced: "work/iced",
  /** How hard the task is for its agent, after counting what it can copy. Absent until assessed. */
  complexity: "work/complexity",
  /** How much there is to do, regardless of difficulty. Absent until assessed. */
  scale: "work/scale",
  /** Canonical repository membership, stored only on owned tasks. */
  repos: "work/repos",
  /** Files to copy; an empty list records that none exist. Absent until assessed. */
  precedent: "work/precedent",
  /** Trusted probe name for a machine-checked gate. */
  probe: "work/probe",
  /** Probe parameters for a machine-checked gate. */
  params: "work/params",
  /** Retry policy frozen when a gate is created. */
  policy: "work/policy",
  /** Current gate lifecycle status. */
  status: "work/status",
  /** Acceptance conditions and their resolution history. */
  criteria: "work/criteria",
  /** Assignment generations and retained release attribution. */
  assignments: "work/assignments",
  /** Attributed closures in chronological order. */
  closures: "work/closures",
  /** Attributed recoveries in chronological order. */
  reopenings: "work/reopenings",
  /** Attributed terminal abandonments in chronological order. */
  abandonments: "work/abandonments",
} as const;

/** Work relationship labels. */
export const workRelations = {
  /** Contextual containment from group to member. */
  parentOf: "parent-of",
  /** Direct prerequisite from dependent to blocker. */
  dependsOn: "depends-on",
  /** Non-contextual connection retained for reference. */
  references: "references",
  /** Review to the task it assesses. Never a prerequisite. */
  reviews: "work/reviews",
} as const;

/** Attribute namespace matched by Work protection guards. */
export const workNamespace = "work/" as const;

/** Link relations accepted by Work operations. */
export type WorkLinkRelation = typeof workRelations.dependsOn | typeof workRelations.references;

export const text = z.string().trim().min(1);
// Unlike text fields, repository keys retain their exact spelling, including whitespace.
export const repoKeysSchema = z.array(z.string());
export const configuredReposSchema = repoKeysSchema
  .min(1)
  .refine((keys) => keys.every((key) => key.trim().length > 0), "Repository keys cannot be blank")
  .refine((keys) => new Set(keys).size === keys.length, "Repository keys must be unique");
const byAt = { by: text, at: z.iso.datetime() };
const criterionChangeSchema = z.object({
  ...byAt,
  kind: z.enum(["resolved", "reopened"]),
  text,
});
export const storedCriterionSchema = z.object({
  id: text,
  condition: text,
  ...byAt,
  changes: z.array(criterionChangeSchema),
});
export const assignmentSchema = z.object({
  id: text,
  assignee: text,
  ...byAt,
  release: z.object({ ...byAt, reason: text }).nullable(),
});
const commonData = {
  description: z.string(),
  closures: z.array(z.object(byAt)),
  reopenings: z.array(z.object({ ...byAt, reason: text })),
  abandonments: z.array(z.object({ ...byAt, reason: text })),
};
const notRecordedSchema = z.object({ status: z.literal("not-recorded") });
const pendingSchema = z.object({ status: z.literal("pending") });
/** Enough of a commit ID to exclude branch names, which move. */
const commit = z
  .string()
  .regex(/^[0-9a-f]{7,64}$/iu, "Expected a commit ID of at least 7 hex characters, not a branch");
export const revisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("snapshot"), commit }),
  z.strictObject({ kind: z.literal("change"), base: commit, head: commit }),
  z.strictObject({ kind: z.literal("version"), version: text }),
  z.strictObject({ kind: z.literal("unversioned") }),
]);
export const resourceSchema = z.object({ id: text, name: text, target: text });
const creatorSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), by: text }),
  notRecordedSchema,
]);
export const deliverySchema = z.discriminatedUnion("status", [
  pendingSchema,
  notRecordedSchema,
  z.object({
    status: z.literal("recorded"),
    ...byAt,
    resource: z.object({ item: text, id: text }),
    revision: revisionSchema,
  }),
]);
export const acceptanceSchema = z.discriminatedUnion("status", [
  pendingSchema,
  notRecordedSchema,
  z.object({
    status: z.enum(["accepted", "rejected"]),
    ...byAt,
    rationale: text,
    reviews: z.array(text),
  }),
]);
export const verdictSchema = z.enum(["approve", "changes-needed", "cannot-assess"]);
export const assessmentSchema = z.discriminatedUnion("status", [
  pendingSchema,
  notRecordedSchema,
  z.object({
    status: z.literal("recorded"),
    ...byAt,
    verdict: verdictSchema,
    // Verdicts recorded before rationales existed have none.
    rationale: text.nullable().default(null),
  }),
]);
/** Facts shared by tasks and groups, but not gates. */
const contextData = {
  creator: creatorSchema,
  resources: z.array(resourceSchema),
  iced: z.boolean().default(false),
};
export const jsonObjectSchema = z.record(z.string(), z.json());
export const gatePolicySchema = z.object({
  everyMs: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
});
const evidence = { evidence: jsonObjectSchema.optional() };
const gateAttemptSchema = z.object({
  at: z.iso.datetime(),
  outcome: z.enum(["failed", "errored"]),
  message: text,
  ...evidence,
});
export const gateStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), round: z.number().int().positive() }),
  z.object({
    status: z.literal("waiting"),
    round: z.number().int().positive(),
    attempts: z.number().int().positive(),
    last: gateAttemptSchema,
    nextAt: z.iso.datetime(),
  }),
  z.object({
    status: z.literal("exhausted"),
    round: z.number().int().positive(),
    attempts: z.number().int().positive(),
    last: gateAttemptSchema,
  }),
  z.object({
    status: z.literal("cleared"),
    at: z.iso.datetime(),
    by: text,
    via: z.enum(["probe", "actor"]),
    message: text,
    ...evidence,
  }),
  z.object({ status: z.literal("dismissed"), at: z.iso.datetime(), by: text, reason: text }),
]);

/**
 * Paths as `path` or `path:line`: from the task's git root, or absolute for a file in another repo.
 * Unique after trimming; existence is deliberately unchecked. A leading "-" is refused because the
 * CLI parser would otherwise let a mistyped flag, such as `--precedent --no-precedent`, become a path.
 */
const precedentSchema = z
  .array(
    text.refine(
      (path) => !path.startsWith("-"),
      'Precedent entries cannot start with "-"; write ./--name for a file really called that',
    ),
  )
  .refine((paths) => new Set(paths).size === paths.length, "Precedent entries must be unique");

export const taskFields = {
  audience: z.enum(["AFK", "HITL"]),
  origin: z.enum(["planned", "unplanned"]),
  priority: z.enum(["P0", "P1", "P2", "P3", "P4"]),
  complexity: z.enum(["low", "medium", "high"]).optional(),
  scale: z.enum(["small", "medium", "large"]).optional(),
  precedent: precedentSchema.optional(),
};
const taskData = {
  kind: z.literal("task"),
  ...commonData,
  ...contextData,
  ...taskFields,
  notes: z.string().nullable(),
  // Every purpose retains criteria, so later classification never discards history.
  criteria: z.array(storedCriterionSchema),
  assignments: z.array(assignmentSchema),
};
const taskDataSchema = z.discriminatedUnion("purpose", [
  z.object({ ...taskData, purpose: z.literal("exploration"), findings: z.string().optional() }),
  z.object({
    ...taskData,
    purpose: z.literal("implementation"),
    delivery: deliverySchema,
    acceptance: acceptanceSchema,
  }),
  z.object({ ...taskData, purpose: z.literal("review"), assessment: assessmentSchema }),
  z.object({ ...taskData, purpose: z.literal("not-recorded") }),
]);
export const workDataSchema = z.compile(
  z.discriminatedUnion("kind", [
    taskDataSchema,
    z.object({ kind: z.literal("group"), ...commonData, ...contextData }),
    z.object({
      kind: z.literal("gate"),
      ...commonData,
      probe: text,
      params: jsonObjectSchema,
      policy: gatePolicySchema,
      status: gateStatusSchema,
    }),
  ]),
);

export type WorkData = z.infer<typeof workDataSchema>;
export type TaskData = z.infer<typeof taskDataSchema>;
export type StoredCriterion = z.infer<typeof storedCriterionSchema>;
/** Purpose of a task, including the explicit state of records that predate purposes. */
export type Purpose = TaskData["purpose"];
export type DeliveryRevision = z.infer<typeof revisionSchema>;
export type Acceptance = z.infer<typeof acceptanceSchema>;
export type Assessment = z.infer<typeof assessmentSchema>;
export type Verdict = z.infer<typeof verdictSchema>;
export type StoredDelivery = z.infer<typeof deliverySchema>;

# 4. Work has exploration, implementation and review purposes

Status: accepted 9 December 2026, ahead of implementation. Extension changes are authorized; UI implementation is out of scope.

## Context

[ADR 1](0001-work-coordination.md) chose one task model. Experience now shows agents inventing different review processes and recording worktrees, branches and results in different places. Users struggle to distinguish delivery from acceptance and to see who participated after an assignment is released.

Tasks are cheap records, independent of agent processes. We want freedom in execution and consistency in recording: recognizable purposes and one home for each fact, without a mandatory pipeline or a long runbook.

## Decision

Keep `kind: "task"` and add three purposes as a discriminated union. Preserve title, description, Notes, lifecycle, priority, audience, origin, edit revision and assignment/history. Keep `kind: "group"` for non-assignable context with nesting and explicit closure. Gates are unchanged.

| Purpose | Intended result | Specific fields |
| --- | --- | --- |
| Exploration | Resolve uncertainty: debugging, spikes, prototypes or comparisons | None beyond shared fields; question/method in description, findings in Notes |
| Implementation | Carry out a change: code, merge, release or operations | Existing acceptance criteria; new delivery and acceptance |
| Review | Assess an implementation or exploration, including a specialist scope | Subject and attributed assessment; findings in Notes |

### One home for resources and results

- Add named resource links on tasks and groups: stable entry ID, name and target. Begin with conventions `worktree`, `branch`, `pr`, `plan` and `document`; allow other names and repeated names. Targets can be URLs, local paths or repository-qualified branches. Reads/search expose these links, showing the source of inherited group links rather than copying them. Work-to-work links remain graph relationships.
- Implementation owns acceptance criteria and delivery. Review follows its subject for criteria, delivery and resources; it has no local criteria or copied revision. Specialist focus belongs in its description. Reviewing exploration does not require adding a delivery schema or criteria to exploration.
- Delivery refers to its resource link and records either a Git snapshot commit, named base/head endpoints, a version, or an unversioned result with linked evidence. A branch is a locator, not a fixed revision. The implementation that squash-merges records the landed commit; a separate release records its version/deployment. A recorded SHA does not preserve Git objects.
- Acceptance is pending, accepted or rejected, with decision actor/time, rationale and references to reviews used. Review assessment is pending or a recorded verdict (`approve`, `changes-needed`, `cannot-assess`) with assessor/time. Neither copies delivery. Historical absence uses an explicit not-recorded state.
- Keep Notes as the one prose findings/result field. Do not add a separate owner, playbook enum, handoff/outcome fields or artifact ownership/cleanup system. Resource links imply neither ownership nor permission to delete.

### Protocol over constraint

Tasks stay editable. Normally keep a handoff stable; on rework, call out changed delivery or criteria, reconsider affected assessments and return acceptance to pending as appropriate. Do not introduce immutable tasks, a mandatory delivery ledger or automatic stale-review detection. Following a mutable subject deliberately cannot prove exactly what a past reviewer saw.

Review closure means assessment complete, even for a negative or inconclusive verdict. Implementation acceptance is a separate decision, not a roll-up of positive reviews. Closing a task does not assert acceptance. Preserve the existing requirement to resolve criteria that were added; criteria may be empty. No universal acceptance gate is added to closure.

The recommended review convention keeps implementation open through review and follow-up, but repositories may close on delivery and track follow-up separately:

```text
Implementation records delivery
  -> Create Review with Implementation as subject
  -> Add Implementation depends-on Review, then release assignment
  -> Reviewer records findings/verdict and closes Review
  -> Implementation becomes ready for a claimant
       |-- correct -> record rework -> reopen Review or create another -> wait again
       |-- finish  -> decide acceptance -> finish remaining scope -> close
       `-- stop    -> abandon and retain outcome
```

Subject and dependency are different relationships. Review must not depend on implementation closure: that would deadlock. Reopening a review normally reuses its dependency; a new review is also valid. Readiness never proves approval or success, including when an abandoned prerequisite closes. Agents inspect outcomes before approval-dependent actions. There is no automatic dispatch or requirement to resume the original agent.

### Actors and history

Add explicit creator attribution and expose existing graph creation time. Keep current assignee, closure attribution and every assignment episode, including assignment ID, assigning actor/time, assignee, releasing actor/time and reason. Assessor, accepting actor, assignee and closer can differ. History records participation, not future responsibility or execution liveness.

Make actors navigable to Identity where resolvable, preserving named and explicitly unknown actors otherwise. Existing event/assignment records remain authoritative; views and indexes are projections. A single task-to-identity edge cannot preserve repeated assignments because Core keys edges by source, target and relation. Authoritative episode nodes, if needed later, require a separate decision.

### One canonical migration

Migrate in place once, preserving all criteria and assessments, Notes, assignment episodes, lifecycle history and IDs. New callers use one schema/API rather than optional legacy fields or a second endpoint.

- New tasks require one of the three purposes. Old tasks with no recorded purpose become `not-recorded`, not guessed implementations; deliberate later classification is allowed.
- Reuse known creation time. Recover creators only from attributable evidence, never first assignee or timestamp proximity.
- Missing historical delivery, acceptance or assessment is `not-recorded`, distinct from pending new work. Never infer approval from closure or put a generic `VOID`/`migrated` string into unrelated fields.
- Absent resource links become an empty collection; do not automatically extract speculative links from prose.
- Unclassified history retains its criteria. Reclassification into Exploration or Review must explicitly preserve historical criteria/assessments rather than discard them because the new variant does not author criteria. Physical storage and its read projection are implementation choices.

## Why

| Alternative | Tradeoff |
| --- | --- |
| One task plus prose conventions | Small schema, but leaves the observed purpose, review and resource ambiguity |
| Separate debugging, spike and prototype types | More specific playbooks; their common learning outcome fits Exploration, with the method in the brief |
| Group-owned artifacts | Shared continuity, but constrains standalone/cross-group resources and couples unrelated lifetimes |
| Dedicated worktree/branch/PR fields | Strong validation; named links provide predictable locations and an open vocabulary without more schema fields |
| Copy criteria/revision into Review or freeze deliveries | Stronger historical proof, but duplicate facts and constrain rework; we choose the explicit protocol instead |
| Acceptance required for every closure | Stronger automatic guarantees, but conflates lifecycle with repo-specific approval policy |
| Direct identity edges as the history | Easy traversal, but loses repeated assignment episodes without additional structure |
| Preserve old API alongside new types | Avoids a one-time migration, but leaves two formats indefinitely |

## Consequences

Purpose, lifecycle, assignment, readiness, delivery, verdict and acceptance remain distinct facts. Separate tasks make commitments visible even when one agent performs all the work. Exploration may stop with a finding or produce the exact patch that implementation later verifies and delivers. Multiple specialist reviews do not alone imply an implementation should be split.

The costs are intentional: link names can drift, mutable subjects weaken historical proof, Notes remains prose, and repository protocols arrange follow-up. This decision does not add artifact retention rules, universal agent continuity, automated acceptance gates or new gate types. Accepted ADR 1 remains as the historical decision; this ADR supersedes its choice against purpose-specific tasks.

The UI POC remains reference material only: [Botlake UI](https://github.com/codethread/botlake-ui), branch `codex/typed-work-storybook`, commit `2c4684dbd12c9f974c7d8f81210cba44909df656`. `lib/client/src/storybook/full-workspace.stories.tsx` contains `Prototypes/Full Workspace` (`prototypes-full-workspace--app`); `lib/client/src/storybook/typed-work/` contains the illustrative TypeScript model, earlier Playground/Comparison and navigable workspace mock. Mock edits reset on reload. Its layouts, forms and status labels are not prescribed, and no UI changes are included in the extension implementation.

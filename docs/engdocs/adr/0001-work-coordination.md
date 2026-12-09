# 1. Work is tasks, context groups and dependencies

Status: accepted 30 October 2026. Implemented in [Work](../../../extensions/work/README.md), [Work Agents](../../../extensions/work-agents/README.md) and [Workflow](../../../extensions/workflow/README.md).

## Context

Work was tracked on a Kanban board with a mandatory epic, feature and task hierarchy. One board lane had to stand for several independent facts, so a child awaiting review could hide a sibling still being implemented. Agents also read a prose rule requiring approval before merge as a reason to stop implementing, or to refuse to finish a review.

## Decision

Use one task model, non-actionable context groups and explicit dependencies. Lifecycle, readiness, assignment, audience, origin and priority are separate facts, and views compose them. Workflows add control flow through explicit authored actions on the same model.

## Why

| Rejected | Reason |
| --- | --- |
| Task types such as investigation, delivery or review | A type that forbids criteria or notes fits only some work. Without an obligation attached, the labels become arbitrary metadata. |
| At least one acceptance criterion per task | An investigation that needs only a supported answer would fabricate a checklist. |
| Several contextual parents | Work must show the same brief however it is found. Other links are references and add no instructions. |
| Assignable groups or task parents | An agent could claim a broad brief while others work its members. The cost is restructuring when a task needs splitting. |
| A blocked flag with a reason | A prerequisite task already carries a brief, an assignee and a priority, and several tasks can wait on it. |
| Dependencies that require success, or an outcome on closure | No observed case justified them. Dependents read the findings and adapt. |
| A close-reason field | It duplicates notes. |
| An independent verifier for criteria | Attribution and history make judgements visible, which was enough to start. |
| An acknowledgement state | Acknowledging a need does not settle it. |
| Releasing assignments after a silent interval | Silence does not prove an agent has gone. Release follows custody settlement or a reported session end; silence only triggers a recheck. |
| Advancing a workflow when its task closes | Closed would silently stand in for approval. |
| Approval as a global stop rule | It blocked permitted work. Constrain the action at its boundary. |

## Consequences

- Closed means no further action is expected, not that the result was good. Readiness therefore never proves a prerequisite succeeded.
- Wrong judgements are recorded and attributable, not prevented.
- Completed work is preserved; new scope becomes new work.

Gates, `work abandon` and automatic binding of AFK claims were added later and are described in the READMEs above.

# 16. Botlake runs agents; Work leaves

Status: accepted 24 December 2026, ahead of implementation. Only the first step is approved. The tag `adr-016` marks this commit, the last one that contains Work.

## Context

Botlake began as a tool for running agents. An extension API grew out of it, and new ideas became extensions because they were cheap to create. They are expensive to maintain, because they share one graph and are joined by packages that exist only to connect them.

At runtime 0.21.0:

- Agents imports Work to find a run's repository, so the agent runner depends on the task tracker.
- Work Agents and Work Auto Bot connect the two. Agents carries hooks that only they use: run lookup, liveness reads, a veto over automatic resumes and a launch-recovery mode.
- Identity keeps a list of names that Work and Work Agents ask it to retain.
- Workflow is built on Work and cannot exist without it.

## Decision

**Botlake is for running agents:** headless runs, seats, identity, mail, activity and the supervisor. Tracking work is a different product.

The first step removes Work, Work Agents, Work Auto Bot and Workflow, with every hook in Agents and Identity that only they used. The rest of Botlake behaves as it did, and Agents stays an extension.

- **No replacement ships with the removal.** Botlake gains no task concept under another name.
- **Nothing is published until ct says so.** Lakes that need Work stay on 0.21.0, which remains on npm.
- **No data is migrated.** Existing databases keep their Work records, which nothing reads.

## Direction, not yet decided

Each of these needs its own agreement, and its own ADR if it goes ahead:

- A run carries an opaque caller-supplied reference, replacing `--target` and the task filters on Activity.
- Botlake runs a configured command when a run ends, so other tools can react.
- Mail Agents and Mail Identity fold into the packages they connect.
- One Botlake serves an account on a host, set up by a configuration file instead of a lake per repository.
- The extension API stops being a public contract. Until that is settled, avoid extending the two APIs in [ADR 11](0011-two-extension-apis.md).
- Work returns as a standalone tracker with its own database and CLI.

## Why

| Rejected | Reason |
| --- | --- |
| Keep Work here and only remove the import from Agents | The connecting packages and their hooks would stay, and they are most of the coupling. |
| Move Work to its own repository as a Botlake extension | It would still need Core, and changes that span both would need two releases. |
| Build the replacement tracker first | Removing Work first shows what Botlake needs from a tracker, and 0.21.0 keeps serving lakes in the meantime. |
| Deprecate Work for a release | ct is the only consumer and can stay on 0.21.0. |

## Consequences

- A lake on the next release has no tasks, gates, workflows, automatic dispatch or release of a dead agent's task.
- Hub, Workhub and the dashboard's task views need Work. They cannot upgrade until they stop using it.
- Until runs carry a reference, a run's repository comes only from the context its caller supplies.
- ADRs [1](0001-work-coordination.md), [4](0004-typed-work.md), [12](0012-task-repositories.md) and [13](0013-purpose-specific-work-records.md) describe code that is no longer here. They stay as the record of Work's design.

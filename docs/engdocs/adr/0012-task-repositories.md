# 12. Tasks name their repositories from a lake's catalog

Status: accepted 15 December 2026 for work group 814-pecan-skies.

## Context

One lake can track work for many repositories. Agents and people need to find a repository's work, and future readers need to know which repository a finished task belonged to. Nothing in Work records this reliably: resources hold arbitrary locators, and titles and briefs are prose.

## Decision

- A lake can list repository keys in `work({ repos })`. Without the list, Work behaves as before.
- When the list is configured, every task, of any purpose and open or closed, holds one or more distinct keys from it, stored sorted in `work/repos`. Tasks state their keys when they are created; nothing is inherited from a parent group or a review's subject. A closed task's keys can be corrected without reopening it.
- Groups show the union of the keys on every task they contain, at any depth, including closed tasks. Groups, gates and remote references store no keys.
- `--repo` filters on `list`, `tree` and `graph` match any of the given keys.
- Startup refuses a lake whose existing tasks lack valid keys. Work never fills them in; history is attributed offline from evidence before the list is enabled or narrowed.
- The `bl` CLI discovers `--repo` from extension metadata, so the native binary is unchanged.

## Why

| Rejected | Reason |
| --- | --- |
| Named resources such as `repo=hub` | A resource target is an arbitrary locator that Work can't check against a finite list, and members inherit their groups' resources, so a task would appear to belong to every repository of its group. |
| A permanent group per repository | Groups are finite context that close when their work is done, and a task has only one containment parent, so it couldn't belong to two repositories or to both a repository and its delivery group. |
| A default or inferred key for old tasks | A guess looks the same as a fact, so filtered history would silently misattribute work. |

## Consequences

- Before enabling the list, finish pending Workflow publications and attribute history offline. Deploy updates to task producers along with the configuration; unconfigured Work refuses explicit keys. A lake that fails the startup check can't be fixed through `bl` and must be corrected offline.
- Keys are lake-local spellings. Renaming or removing one means rewriting every task that uses it.
- Work spanning several repositories can name each of them; coordination uses the repository where that work belongs, not a placeholder.

# 8. One command releases the runtime and the plugins

Status: accepted 10 December 2026. Implemented in [the release command](../../../scripts/release.ts) and rehearsed by [its smoke](../../../scripts/release-smoke.ts).

## Context

Two Botlake workflows released the runtime and the plugins. Their tasks asked an agent to run one command, report back and run the next. A script can do that itself, and the instructions around it could not be linted or tested.

## Decision

- **`mise run release TARGET BUMP` does the whole release.** The caller picks the bump; nothing infers it. Only ct can run a major, from a terminal.
- **A release is one atomic push.** The release commit, the commit opening the next runtime patch, `dist-plugins` and the tag reach origin together, after every check has passed on that commit.
- **Origin and npm hold the state.** A tag means released. `refs/closed/TAG` means verified, or given up on. A tag without one is finished before anything new starts, so rerunning is always safe.
- **Changelog entries land with their change**, under `## Unreleased`. The release stamps the version and adds no title.

This replaces the parts of [ADR 7](0007-tag-publishes-npm.md) that name the old workflow. The tag still publishes.

## Why

| Rejected | Reason |
| --- | --- |
| Inferring the bump from commit titles | ct wants it stated. |
| Keeping the workflows as wrappers | They only relayed commands. |
| A local state file | Another machine or agent could not resume from it. |
| Treating "npm lists it" as verified | A release that failed its published check would be forgotten once main moved on. |

## Consequences

- If main moves during the checks, the push is refused and the checks run again.
- Giving up on a bad release is a deliberate push of its closed ref. The command prints it.
- Tags made before this decision have no closed ref, so the first run for each target verifies its latest release and stops.

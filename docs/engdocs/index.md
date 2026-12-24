# Botlake engineering docs

- [Overview, development and limits](overview.md)
- [Roll back a CLI release](cli-release.md)
- [Replace or recover a source-linked lake](core-cutover.md)
- [Measure plugin start-up cost](plugin-startup.md)
- [Activity retention requirements](activity-retention.md)
- [Move a lake to Activity retention](activity-cutover.md)
- [Rehearse stopped Activity migration](activity-migration-trial.md)

## Decisions

- [1. Work is tasks, context groups and dependencies](adr/0001-work-coordination.md) (code removed by ADR 16)
- [2. Mail stores messages as graph nodes](adr/0002-graph-mail-storage.md)
- [3. One process per lake; pools are opt-in](adr/0003-standalone-lakes-opt-in-pools.md)
- [4. Work has exploration, implementation and review purposes](adr/0004-typed-work.md) (code removed by ADR 16)
- [5. The supervisor is a compiled Bun executable with native custody](adr/0005-bun-supervisor.md)
- [6. Run cost is one session usage event per activity stream](adr/0006-session-usage.md)
- [7. An npm-v tag publishes the runtime from GitHub Actions](adr/0007-tag-publishes-npm.md)
- [8. One command releases the runtime and the plugins](adr/0008-one-command-release.md)
- [9. The same command releases the CLIs](adr/0009-cli-release-command.md)
- [10. Botlake is an Effect repo](adr/0010-effect-repo.md)
- [11. Extensions have two authoring APIs](adr/0011-two-extension-apis.md)
- [12. Tasks name their repositories from a lake's catalog](adr/0012-task-repositories.md) (code removed by ADR 16)
- [13. Work records results by purpose, not in generic notes](adr/0013-purpose-specific-work-records.md) (code removed by ADR 16)
- [14. Activity keeps text in daily files and totals in the main database](adr/0014-activity-retention.md)
- [15. Core reads host sleep from kernel clocks through `bun:ffi`](adr/0015-host-sleep-evidence.md)
- [16. Botlake runs agents; Work leaves](adr/0016-botlake-runs-agents.md)

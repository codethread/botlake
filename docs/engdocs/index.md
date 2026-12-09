# Botlake engineering docs

- [Overview, development and limits](overview.md)
- [CLI and Homebrew releases](cli-release.md)
- [Compare the Go and Bun supervisors](supervisor-comparison.md)

## Decisions

- [1. Work is tasks, context groups and dependencies](adr/0001-work-coordination.md)
- [2. Mail stores messages as graph nodes](adr/0002-graph-mail-storage.md)
- [3. One process per lake; pools are opt-in](adr/0003-standalone-lakes-opt-in-pools.md)
- [4. Work has exploration, implementation and review purposes](adr/0004-typed-work.md)
- [5. The supervisor is a compiled Bun executable with native custody](adr/0005-bun-supervisor.md)

# Overview

Botlake runs one lake per workspace. Three layers cooperate, and each README or directory below is the place to start reading:

| Layer | Owns | Start at |
| --- | --- | --- |
| Supervisor (`botlake`, Go) | Lake routing, generations, admission and process custody | `cli/cmd/botlake`, `cli/internal` |
| Client (`bl`, Rust) | Invoking a lake's structured operations | `cli/bl` |
| Lake (Bun process) | One SQLite graph, operations, events, wakes and the extension API | [Core](../../packages/core/README.md) |
| Extensions | One domain each; a lake selects them explicitly | Each `extensions/*/README.md`, or `botlake lake info` |
| Harness plugins | Identity and mail adapters for native agent sessions | Each `plugins/*/README.md`, [native session protocol](../../packages/native-session/README.md) |

Blackbox tests in `tests/blackbox` and the `scripts/*-smoke.ts` scripts drive real CLIs against disposable databases. The private `.botlake` workspace dogfoods the packages from this checkout.

Botlake began as a port of [millstrand](https://github.com/codethread/millstrand). The [decision records](index.md#decisions) hold the reasons behind the larger design choices.

## Development

`mise run` prepares a checkout and prints the next steps; `mise tasks` lists every task.

- **Shared lake:** linked worktrees use the main checkout's `.botlake` configuration and `world.db`, so the running lake does not load a worktree's changes.
- **After a Core, extension or `.botlake` change:** run `botlake lake restart`.
- **After a CLI change:** run `bun run build:cli`. `bl` changes apply at the next invocation; `botlake` changes also need the supervisor replaced.
- **Replacing the supervisor** ends process custody and stops every lake on the host. Get authorization first, then start the lakes again.

## Limits

These are deliberate gaps, not defects:

- **Data:** Core supports only the current database generation, without migrations or a compatibility layer. An extension migrates its own records when it activates, as [Work](../../extensions/work/src/migration.ts) does.
- **Setup:** `botlake init` writes empty configuration; it installs and selects nothing. Durable auto-start registration is not implemented.
- **Deadlines:** operation deadlines signal cancellation cooperatively. Evaluation runs in a separate caller-side process with an enforced deadline; it is trusted code, not a sandbox, and completed mutations stay committed when a script fails.
- **Delivery:** wakes and crash-recovered Cron actions are at least once. Deduplicate external effects using occurrence IDs.
- **Custody:** process custody lasts for the supervisor's lifetime. A lake restart adopts retained processes; replacing the supervisor does not.
- **Agents:** managed launches are headless, and provider defaults do not bypass approval prompts. Caller-sensitive seat visibility, live alias registration and arbitrary overlays are not implemented.
- **Work:** there is no dashboard, automatic dispatch or notification delivery. Cross-lake identity replication is not implemented.
- **Provider tests:** they use deterministic subprocess fixtures, so a configured model name does not prove the CLI or model is installed.

# Overview

Botlake runs one lake per workspace. These layers cooperate, and each README or directory below is the place to start reading:

| Layer | Owns | Start at |
| --- | --- | --- |
| Supervisor (`botlake`, Bun with a Rust addon) | Lake routing, generations, admission and process custody | `cli/botlake/src/entrypoints`, `cli/crates` |
| Client (`bl`, Rust) | Invoking a lake's structured operations | `cli/bl` |
| Lake (Bun process) | One SQLite graph, operations, events, wakes and the extension API | [Core](../../packages/core/README.md) |
| Extensions | One domain each; a lake selects them explicitly | Each `extensions/*/README.md`, or `botlake lake info` |
| Harness plugins | Identity and mail adapters for native agent sessions | Each `plugins/*/README.md`, [native session protocol](../../packages/native-session/README.md) |

The Bun supervisor first ships in CLI 0.4.0. What Homebrew installs is whatever tag [`Formula/botlake.rb`](../../Formula/botlake.rb) points at, which can be older than this checkout.

Blackbox tests in `tests/blackbox` and the `scripts/*-smoke.ts` scripts drive real CLIs against disposable databases. The private `.botlake` workspace dogfoods the packages from this checkout.

A test that starts a real process or socket lives in `tests/blackbox` or the supervisor's `cli/botlake/test/contract`. Every other `*.test.*` file is a unit test and must finish within 20 ms: `mise run test:unit` finds them across the repository and fails any slower one ([`scripts/unit-budget.ts`](../../scripts/unit-budget.ts)), and `mise run test:path -- <path>` runs one path with no limit while you develop.

Botlake began as a port of [millstrand](https://github.com/codethread/millstrand). The [decision records](index.md#decisions) hold the reasons behind the larger design choices.

## Development

See [development setup](../../AGENTS.md#development-setup) for checkout bootstrap and post-landing installs.

- **Shared lake:** linked worktrees use the main checkout's `.botlake` configuration and `world.db`, so the running lake does not load a worktree's changes.
- **After a Core, extension or `.botlake` change:** the operator runs `botlake lake restart` after syncing any changed lockfile in main. Managed runs cannot restart a lake on the account’s default supervisor; see `botlake lake restart --help`.
- **Supervisor dependencies:** `cli/botlake` uses the root Bun workspace and lockfile. `bl` and the addon share the Cargo workspace in `cli/`.
- **After a CLI change:** run `mise exec -- bun run build:cli`. `bl` changes apply at the next invocation; `botlake` changes also need the supervisor replaced.
- **Replacing the supervisor** ends process custody and stops every lake on the host. Get authorization first, then start the lakes again.

### Inspect a running supervisor

`botlake inspect` prints a read-only snapshot: member states and recent transitions, in-flight calls, buffers, custody, dropped log lines and memory. It takes no lifecycle lock, so it still answers when a lake command is waiting. Each sample holds at most 64 entries and reports the full count. The memory figures overlap, so do not add them.

Logs are JSON lines on stderr. The three most recent crashed-lake logs are kept in `BL_HOME/lake-crashes/`. Set `BL_OTLP_ENDPOINT` to a full OTLP traces URL to export spans; export is off by default.

## Limits

These are deliberate gaps, not defects:

- **Data:** Core supports only the current database generation, without migrations or a compatibility layer. An extension migrates its own records when it activates, as [Work](../../extensions/work/src/migration.ts) does.
- **Setup:** `botlake init` selects Batteries and installs its dependencies, unless a root `bun.lock` exists. Durable auto-start registration is not implemented.
- **Deadlines:** operation deadlines signal cancellation cooperatively. Evaluation runs in a separate caller-side process with an enforced deadline; it is trusted code, not a sandbox, and completed mutations stay committed when a script fails.
- **Delivery:** wakes and crash-recovered Cron actions are at least once. Deduplicate external effects using occurrence IDs.
- **Custody:** process custody lasts for the supervisor's lifetime. A lake restart adopts retained processes; replacing the supervisor does not. An orderly stop sends `SIGTERM` to each process group, then `SIGKILL` two seconds later. A fatal supervisor exit leaves them running.
- **Agents:** managed launches are headless, and provider defaults do not bypass approval prompts. Caller-sensitive seat visibility, live alias registration and arbitrary overlays are not implemented.
- **Work:** there is no dashboard, automatic dispatch or notification delivery. Cross-lake identity replication is not implemented.
- **Provider tests:** they use deterministic subprocess fixtures, so a configured model name does not prove the CLI or model is installed.

### Supervisor limits

The [supervisor decision](adr/0005-bun-supervisor.md) records the measured costs. These limits are accepted:

- **Lifecycle lock:** starts, stops, restarts, `lake status` and `lake info` share one lock. A runner that survives `SIGKILL`, or a filesystem that stops answering, can hold it without limit. Running calls continue, and a second termination signal still exits.
- **Runner launch:** Bun spawns a runner synchronously, so a filesystem stall at that moment can block the whole supervisor. This has not been measured.
- **Custody threads:** custody calls and owned jobs share four native threads across all workspaces. A launch stalled on a hung filesystem can delay the others.
- **Stalled readers:** a client that stops reading keeps its upstream slot, even after its lake has gone. When all 1,024 slots are held, calls to healthy lakes are refused. `inspect` marks such calls `blockedOnReader`.
- **Crash loops:** each unintentional exit gets one replacement, with no backoff, so a lake that crashes after every start loops. A replacement that fails to start is not retried.
- **Exiting lakes:** a call admitted while its runner is exiting can fail with `delivery uncertain`, because the route stays published until exit handling finishes.
- **Orphaned descendants:** when a managed process exits on its own, descendants left in its group keep running, and neither cancel nor shutdown signals them.
- **Renamed workspaces:** renaming a workspace directory strands its managed processes until the supervisor shuts down.
- **Retained state:** custody ledgers and acknowledged records last for the supervisor's lifetime. If a crash log cannot be archived, its run directory stays behind.
- **Fatal reports:** the report of surviving processes has two seconds, so it can be incomplete. During an orderly stop it can also list a process that the stop then terminates.
- **Instance lock:** checking the lock and removing the socket are separate system calls. If the lock path is replaced between them, the old supervisor can remove its successor's socket.
- **Endless rejections:** a lake's rejection body is read until 4 MiB without a deadline.
- **Failed evaluation:** `lake eval` reports the original failure, not later failures while its process is cleaned up.

# Development

## Setup

Requires mise. Trust the repository's `mise.toml` if prompted, then run `mise run` (or `mise run bootstrap`) from the checkout root. This prepares pinned Bun, Go and Rust toolchains, agent skills, the root Bun workspace and the Go `botlake` and Rust `bl` executables in `out/`, without starting services or installing global commands. The explicit `mise run install` additionally installs the CLIs into `GOBIN` or `~/.local/bin`, preserving the dots host-bootstrap handoff. Use a temporary `GOBIN` to verify installation without replacing the host's commands.

`bun run build:cli` rebuilds just the binaries, without syncing skills or installing packages. It builds `bl` in release mode with `cli/bl/Cargo.lock`; Cargo keeps artifacts in `cli/bl/target/` unless you configure a different target directory.

The root workspace and `bun.lock` include the private [dogfood manifest](../../.botlake/package.json). Its `workspace:*` dependencies use Core and extensions directly from this checkout. Install from the repository root to refresh the shared lockfile.

`bun run -- skillbox sync --frozen` restores the bundles selected in `skillbox/config.json` without rewriting `skillbox/lock.json`. It refuses a missing or stale lock. To refresh the lock after intentional changes, run `bun run -- skillbox sync` explicitly, review the diff, and commit shared config and lock changes together. Edit Botlake-owned sources in `skillbox/botlake/`, not the ignored `.agents/skills/` installation or its `.claude/skills` link.

If no supervisor is running, start it in a separate terminal with the host's existing `botlake start` command. Then `mise run setup` starts this checkout's lake using the local binary in `out/`. The UI server itself starts separately from the UI checkout.

## Development lake

The private `.botlake` workspace dogfoods local Core and extension packages through its [package manifest](../../.botlake/package.json). The shared preset owns the published UI dependency and the lake selects its exported UI descriptor rather than declaring UI directly. Source configuration lives in its [lake definition](../../.botlake/lake.ts), [shared configuration](../../extensions/ct-config/README.md) and [lake wrappers](../../.botlake/src/). Use `bl agent catalog` for effective seat selection rather than relying on a duplicated list of model aliases.

Git discovery shares the main checkout's configuration and ignored `.botlake/world.db` across subdirectories and linked worktrees. Installing dependencies does not build UI or launch agents; Cron has no jobs until configured. Work Agents remains an explicit optional configuration.

Install the [native identity](../../plugins/identity/README.md) and [mail](../../plugins/mail/README.md) plugins before launching native sessions. They are private harness integration, not npm runtime packages, and share one lockstep version in every manifest (`bun scripts/plugin-release.ts bump X.Y.Z`). Hosts install a released `plugins-vX.Y.Z` tag from the `dist-plugins` branch, which holds only `bun scripts/plugins.ts --release` output: a Claude Code and Codex marketplace root plus the root `package.json` Pi loads. The `plugin-release` workflow cuts annotated tags. The tag and dist commit messages both carry `Source-Commit: <main SHA>` and `Mail-Minimum: X.Y.Z` trailers; `released` verifies them against the source. To test unreleased changes, `mise run plugins` builds `out/plugins`, whose versions carry a content digest so harness caches refresh on every rebuild. Managed runs are headless. For configured seats and delegation, use the [Agents guide](../../extensions/agents/README.md#catalog-and-routing); flags and database overrides are described by [Flags](../../extensions/flags/README.md).

## CLI changelog

`botlake` and `bl` share one CLI version, set in [`cli/internal/app/VERSION`](../../cli/internal/app/VERSION), so their release history belongs to `cli/`, separate from the independently versioned published Bun packages. Curate verified release facts in [`cli/changelog.json`](../../cli/changelog.json), starting with the first tagged CLI release. Follow the [CLI release procedure](cli-release.md) to publish the binaries through Homebrew. Generate `cli/CHANGELOG.md` with `bun run changelog:generate`, validate generated-file sync with `bun run changelog:check`, and query recorded releases with `bun run changelog -- --since VERSION` or `--release VERSION`. Queries use `out/botlake --version`; `--version VERSION` selects another installed-version cutoff. `bun run check` includes the sync validation.

## Rebuild and reload

- CLI changes: rebuild local binaries with `bun run build:cli`; explicitly install them with `mise run install` when deploying. Changes to `bl` take effect at the next invocation. To replace the `botlake` supervisor, restart it through its process manager, or stop/start it manually, only with authorization. Supervisor replacement ends process custody and clears published lake routes; start the required lakes again.
- Lake-local configuration changes: `botlake lake restart`.
- Local Core, extension or shared configuration changes: `botlake lake restart` loads the updated workspace source. Published consumers still need a release and dependency update before restarting.

Core stays extension-independent. Cross-package imports use declared dependencies and public exports, never relative source paths; Oxlint enforces the seam. Package prerequisites must be selected explicitly. See [contribution rules](../../AGENTS.md).

## Verify

```sh
bun run check
bun run check:go
bun run check:rust
cargo test --manifest-path cli/bl/Cargo.toml --locked
bun run test
bun scripts/schema.ts workspace
bun scripts/benchmark.ts 24
bun scripts/cli-smoke.ts # Fresh lake + read-only snapshot clone of this checkout
bun scripts/work-smoke.ts
bun scripts/workflow-smoke.ts
bun scripts/runtime-release-smoke.ts # runtime-release workflow in a disposable lake; reads npm, needs NPM_TOKEN
bun scripts/plugin-release-smoke.ts # plugin-release workflow in a disposable lake and bare origin; reads npm
bun scripts/work-agent-smoke.ts
bun scripts/runtime-extension-smoke.ts # Typed composition, lifecycle and restart over disposable SQLite
```

Blackbox fixtures build `botlake` with `-trimpath` and `bl` with `--locked` in Cargo's dev profile, reusing Cargo's target cache. They pack and install packages outside the checkout, then exercise real Go, Rust and Bun processes against disposable databases. Run a single test file with `bun test tests/blackbox/NAME.test.ts`. Schema export also accepts `job`, `agents` or `flags`; each schema is owned by its package. See [Workflow verification](../../extensions/workflow/README.md#persistence), [runtime limits and native smoke verification](LIMITS.md) and [pool measurements](pool-benchmark.json).

# Development

## Setup

Requires mise. Trust the repository's `mise.toml` if prompted, then run `mise run` (or `mise run bootstrap`) from the checkout root. This prepares pinned Bun, Go and Rust toolchains, agent skills, the root Bun workspace, the [Bun supervisor package](../../cli/botlake/package.json) and the compiled Bun `botlake`, Rust `bl` and reference `botlake-go` executables in `out/`, without starting services or installing global commands. The explicit `mise run install` additionally installs the CLIs into `GOBIN` or `~/.local/bin`, preserving the dots host-bootstrap handoff. Use a temporary `GOBIN` to verify installation without replacing the host's commands.

`bun run build:cli` rebuilds just the binaries, without syncing skills or installing packages. It builds `bl` and the embedded `botlake_node` addon in release mode with `cli/Cargo.lock`; Cargo keeps artifacts in `cli/target/` unless you configure a different target directory. All three report the same `cli_build_id` from `bl`. `cli/botlake` sits outside the root workspace with its own `bun.lock`, so install it with `bun install --frozen-lockfile` inside that directory. Its [design](prd/bun-daemon.md) explains the layers, the Rust crates and the tests. To run it beside the Go reference, follow [Compare the Go and Bun supervisors](supervisor-comparison.md).

The root workspace and `bun.lock` include the private [dogfood manifest](../../.botlake/package.json). Its `workspace:*` dependencies use Core and extensions directly from this checkout. Install from the repository root to refresh the shared lockfile.

`skillbox sync` restores the bundles selected in `skillbox/config.json`, verifying contents against `skillbox/lock.json`; commit both files together. Botlake-owned sources live in `skillbox/botlake/`. Edit those sources, not the ignored `.agents/skills/` installation or its `.claude/skills` link. Sync rejects source hash drift rather than updating the lock.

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
cargo test --manifest-path cli/Cargo.toml --workspace --locked
bun run test:botlake # Supervisor unit tests
bun run test
bun run test:compat # Released wire peers, against the candidate supervisor
bun scripts/schema.ts workspace
bun scripts/benchmark.ts 24
bun scripts/cli-smoke.ts # Fresh lake + snapshot clone of a disposable seeded lake
bun scripts/work-smoke.ts
bun scripts/workflow-smoke.ts
bun scripts/runtime-release-smoke.ts # runtime-release workflow in a disposable lake; reads npm, needs NPM_TOKEN
bun scripts/plugin-release-smoke.ts # plugin-release workflow in a disposable lake and bare origin; reads npm
bun scripts/work-agent-smoke.ts
bun scripts/runtime-extension-smoke.ts # Typed composition, lifecycle and restart over disposable SQLite
```

Blackbox fixtures build `botlake-go` with `-trimpath`, `bl` and the addon with `--locked` in Cargo's dev profile, and compile `botlake`, once per test run. `BOTLAKE_SUPERVISOR` selects the executable that runs `start`, and `BOTLAKE_ADMIN` selects the one that runs every other `botlake` command, including through `PATH`. Each is `bun` (default) or `go`. The fixtures pack and install packages outside the checkout, then exercise real Go, Rust and Bun processes against disposable databases. Run a single test file with `bun test tests/blackbox/NAME.test.ts`. Schema export also accepts `job`, `agents` or `flags`; each schema is owned by its package. See [Workflow verification](../../extensions/workflow/README.md#persistence), [runtime limits and native smoke verification](LIMITS.md) and [pool measurements](pool-benchmark.json).

`bun run test:compat` reruns the wire-facing blackbox cases with `bl` built from `v0.3.4` and published Core `0.7.5`. It also exercises the Go admin built from `v0.3.5` alongside the Bun admin from the checkout. The suite selects its own pairings and runs separately from `bun run check`. The checkout needs both tags and registry access for the pinned dependencies.

### Supervisor checks outside the suites

Run these separately when changing the supervisor, its adapters or the Rust crates, and before a release. The blackbox suite already includes the compiled supervisor’s refused/stalled trace-export check; the adapter suite below also checks filesystem stalls and the export/shutdown deadline.

```sh
(cd cli/botlake && bun run test:contract) # Listener, transport, filesystem and start; quiet stream opt-in
bash cli/botlake/test/standalone-lake-host-contract.sh # Lake host with real runners: handshake, lease, bounded exit, crash logs, child descriptors and mask
bun cli/botlake/test/contract/custody/run.ts # Custody bridge, from source and embedded
bun cli/crates/custody/proof/run.ts # Custody wait ownership under Bun child churn
(cd cli/botlake/test/contract && BOTLAKE_QUIET_CONTRACT=1 bun test transport/quiet.test.ts) # 310 s quiet stream
```

On Linux arm64, use a non-root container with a reaping init. Run both custody commands above, `bun run test:botlake`, `(cd cli/botlake/test/contract && bun test listener)` and the blackbox subset:

```sh
bun test tests/blackbox/{custody,lifecycle,listener-clients,events}.test.ts
```

Run the installed-artifact smoke with the [archive build procedure](cli-release.md) on each platform. The saturation probe that selected the lake transport, `cli/botlake/test/contract/transport/saturation-probe.ts`, documents its arguments in its header. `bun scripts/supervisor-soak.ts SUPERVISOR ADMIN SECONDS REPORT.json` soaks built executables: run with `3600` to qualify the hour, then `86400` for the release soak. Put the matching `bl` beside `ADMIN` and use a fresh report path. The final report and command exit status, not elapsed time or a live sample journal, give the verdict.

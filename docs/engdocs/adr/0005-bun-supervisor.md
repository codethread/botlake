# 5. The supervisor is a compiled Bun executable with native custody

Status: accepted 9 December 2026. Implemented in `cli/botlake` (TypeScript) and `cli/crates` (Rust). CLI 0.4.0 is the first release to carry it and removes the Go supervisor it replaces; the [CLI changelog](../../../cli/CHANGELOG.md) lists what changed for users.

## Context

A supervisor holds client streams for days and keeps managed processes alive while lakes restart. The Go supervisor did that without unit tests or any way to inspect it while running. The first Bun version copied Go byte for byte. That preserved accidents, such as rounding large integers, so the target became what released peers can observe.

## Decision

- **Runtime:** `botlake` is one Bun executable compiled with bytecode, built on Effect. Pure domain code, ports, application, adapters and entrypoints are separate layers, and Oxlint enforces their imports. The supervisor never imports `@botlake/core`; each lake installs its own.
- **Lifecycle:** one pure XState machine per member chooses every command, and one interpreter executes them. Results carry the member's generation and are dropped once it has moved on.
- **Wire contract:** both protocols stay at version 1. The contract is member names, the JSON value and presence of each member, frame order, size limits, `delivery` values, and an error's `type`, `code` and `details`. Key order, whitespace and most error prose are not. Forwarded values are the sender's original bytes. `bun run test:compat` checks the released `bl` and Core, and `--legacy-go-admin` checks the last Go admin, v0.3.5.
- **Native code:** process custody, owned jobs, file locks and workspace discovery live in Rust crates behind a coarse N-API addon embedded in the executable. `bl` shares the discovery crate.
- **Failure:** each failure is contained in the smallest safe scope. Only an orderly shutdown terminates custody processes. A fatal exit refuses new launches, reports the live ones and leaves them running.
- **Streams:** no stream has an idle timeout. The supervisor refuses calls loudly at its own limit of 1,024 open exchanges instead of queueing them.
- **Distribution:** Homebrew builds both executables from source on the user's machine, where they are ad hoc signed. There are no prebuilt binaries. The executable embeds the Bun that compiled it, so Homebrew's Bun is part of what a release qualifies.

## Why

Probes on macOS arm64 with Bun 1.4.2 and 1.4.4 decided the main choices.

| Rejected | Reason |
| --- | --- |
| Custody in JavaScript | Bun reaps a child before JavaScript sees the exit. An unreaped group leader is what makes it safe to signal its process group. |
| `bun:ffi` | Documented as experimental. An N-API addon loaded from source and from a compiled executable. |
| `Bun.listen` | It closes the connection when a client half-closes, and lost a delayed reply. The listener uses `node:net`. |
| Effect's socket server | Closing it while a client had stopped reading never returned. |
| `fetch` to reach a lake | It silently queues beyond 256 requests, across lakes, so one lake can starve another. `node:http` held 3,000 while another lake answered in milliseconds. |
| Parsing and re-encoding forwarded values | It rounded `9007199254740993` and turned `1e400` into `null`. |
| Running from source | Warm `botlake status` took about 64 ms, against about 8 ms compiled and 6 ms for Go. |
| Bun's own extraction of the embedded addon | Concurrent cold starts collided and failed to load it. Botlake publishes one content-addressed copy per user by rename. |

## Measured cost

All figures are from one loaded macOS arm64 host. Each belongs to the build named, and none is a guarantee. Those builds predate 0.4.0 and pinned Bun 1.4.2, not the Bun 1.4.5 that 0.4.0 targets.

**Relay tail latency misses the target of twice Go.** Raw socket-to-runner p99 at eight concurrent calls, Bun/Go in ms, from two reversed-order pairs on the first candidate (recorded in `a695383`):

| Reply              | Pair 1      | Pair 2      |
| ------------------ | ----------- | ----------- |
| Successful call    | 2.75 / 1.14 | 3.00 / 0.94 |
| Ordinary rejection | 2.91 / 0.77 | 2.75 / 0.80 |

On a clean-archive build under heavier load, p99 was 2.8 to 3.0 times Go's for successful calls and 2.2 to 4.0 times for rejections; means and medians stayed under twice Go. The ratio to Go was not remeasured after the Effect rework. Replacing the lake I/O adapters (`33da781` to `1fb47a5`) moved successful p99 from 4.14 to 4.24 ms and rejection p99 from 3.71 to 3.64 ms. The relay opens a fresh, cancellable exchange per call. Do not trade isolation, backpressure or diagnostics for this number.

**Admin commands start more slowly.** At `eea82ad`, over 600 warm launches per cell, p50 / p99 in ms:

| Command                   |           Go |           Bun |
| ------------------------- | -----------: | ------------: |
| `--version`               |  5.99 / 7.87 | 15.74 / 19.63 |
| Offline `status`          | 6.31 / 10.89 | 18.29 / 31.08 |
| Live `status` (Go server) |  6.92 / 9.51 | 18.32 / 25.56 |

**The supervisor uses more memory.** In one early run with one lake, resident memory was 43 MiB at start against 12 MiB for Go, and 190 MiB after a minute of sustained relaying against 24 MiB. It stayed there after 30 s idle while the JavaScript heap fell to 9 MiB. Retention by the allocator is the likely, unproven, cause. No ratio to Go was agreed.

**Soaks** compare median resident memory early and late in a run. Runs of an hour or less allow 12 MiB of growth and day runs allow 8 MiB.

| Build | Run | Result |
| --- | --- | --- |
| `2dbdb08`, before the Effect rework | 30 minutes | Failed: 70.2 to 90.8 MiB |
| `2dbdb08` and an earlier build | Five repeats of 30 minutes | Passed: -2.4 to +7.6 MiB |
| `2dbdb08` | 24 hours | Passed |
| `95c21f1`, the branch before its merge with main | 1 hour | Passed: 107.5 to 116.9 MiB |
| `95c21f1` | 24 hours | Failed: one gap between pressure samples was 135.014 s (limit 135 s). The final stream and custody checks passed. |

The 30-minute failure was neither reproduced nor explained. No leak was shown, and runs this short cannot exclude a slow one. A release's own soak verdict is recorded in its GitHub release, not here.

## Consequences

- The [supervisor limits](../overview.md#supervisor-limits) are accepted, not solved.
- Custody must be the only reaper of its children, so `botlake start` refuses to run while `BUN_FEATURE_FLAG_NO_ORPHANS` is defined. Custody ships on a platform only after its wait-ownership proof passes there.
- CLI 0.4.0 targets macOS arm64, the only platform that has run the full set of checks (on `95c21f1`). A release needs [its own run](../cli-release.md). Linux arm64 passed a subset on a build before the Effect rework and has not been tested since. Linux x64 and macOS x64 are unverified. Linux needs glibc 2.34, kernel 5.4 and a visible `/proc`.
- Supervisor unit tests and adapter contracts are kept, unlike the usual cycle of deleting tests, because a long-lived process needs a fast regression check.
- Effect's platform modules are marked unstable, so they are pinned and confined to adapters.
- Later work has a place to attach. `LakeHost` carries members and each database lease is a per-member descriptor, which is where a [pool](0003-standalone-lakes-opt-in-pools.md) host fits. The custody crate does not depend on N-API, so a separate process could host it. Membership changes pass through one registry, where restoring lakes after a supervisor restart would attach.

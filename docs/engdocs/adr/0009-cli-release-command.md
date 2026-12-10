# 9. The same command releases the CLIs

Status: accepted 10 December 2026. Implemented in [the CLI target](../../../scripts/release/cli.ts). Extends [ADR 8](0008-one-command-release.md).

## Context

A CLI release was a page of manual steps: tag, bundle, GitHub release, formula, and an isolated Homebrew to test it in. Every release also waited for a 24-hour soak.

## Decision

- **The formula goes out last.** The tag and the GitHub release come first; main gets the formula once Homebrew has installed it from the public URLs. Until then users keep the previous version, and a rerun continues.
- **Homebrew checks the formula under another name.** `botlake-release-check` is keg-only and removed afterwards, so it builds with the real Homebrew without touching the installed Botlake.
- **The soak lasts one hour, and only when the supervisor changed** since the last CLI release. A day-long soak happens only when ct asks.

## Why

| Rejected | Reason |
| --- | --- |
| A second, isolated Homebrew | It needed a copy of every build dependency, pinned by version. |
| Publishing the formula, then checking it | Users could install a formula that does not build. |
| Prebuilt bottles | Only two machines install the CLIs. |

## Consequences

- A release that changes the supervisor holds main still for over an hour, or starts again.
- For a few minutes the tag and GitHub release are newer than the formula.

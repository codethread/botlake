---
name: release
description: Use when asked to land a branch, release, publish or cut a version of Botlake's npm runtime packages, Go CLIs or harness plugins.
---

# Release and land

Map the request to its entry point; each one owns its procedure.

| Term | Entry point | Tag |
| --- | --- | --- |
| Land a branch | Finish its worktree with the repository's finish policy (`wktree config explain` shows it). | none |
| Release, publish or cut the runtime (npm) | Start the `runtime-release` workflow in this repository's lake, then follow `bl prime workflow`. | `npm-vX.Y.Z` |
| Release the Go CLIs (`botlake`, `bl`) | `docs/engdocs/cli-release.md` | `vX.Y.Z` |
| Release the harness plugins (Claude Code, Codex, Pi) | Start the `plugin-release` workflow in this repository's lake, then follow `bl prime workflow`. | `plugins-vX.Y.Z` on `dist-plugins` |

"Release" alone means the npm runtime. Start it with the version main carries, the first `CHANGELOG.md` heading, unless ct names another:

```sh
bl workflow start runtime-release --input '{"version":"X.Y.Z","approval":"granted"}'
```

ct asking for a release is the approval grant. Use `"approval":"ask"` only when ct asks to confirm the candidate before publishing.

Test the plugins before releasing them; the `plugin-testing` skill covers each harness, from a local build or a `plugins-v*` tag. Start a plugin release with the next version after the latest `plugins-v*` tag unless ct names one; the same approval rule applies:

```sh
bl workflow start plugin-release --input '{"version":"X.Y.Z","approval":"granted"}'
```

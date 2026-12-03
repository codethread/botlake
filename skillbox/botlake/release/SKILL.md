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
| Release the harness plugins | Not yet available: a `plugin-release` workflow will build them onto the `dist-plugins` branch. | `plugins-vX.Y.Z` |

"Release" alone means the npm runtime. Start it with the version main carries, the first `CHANGELOG.md` heading, unless ct names another:

```sh
bl workflow start runtime-release --input '{"version":"X.Y.Z","approval":"granted"}'
```

ct asking for a release is the approval grant. Use `"approval":"ask"` only when ct asks to confirm the candidate before publishing.

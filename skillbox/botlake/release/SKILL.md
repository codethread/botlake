---
name: release
description: Use when asked to land a branch, release, publish or cut a version of Botlake's npm runtime packages, CLIs or harness plugins.
---

# Land and release

**Land:** run `wktree finish --title "type(scope): summary"` from the branch's worktree.

**Release:** from an up-to-date checkout of main, run `mise run release` to see what is unreleased, then release the target you worked on. ct asking is the approval; ask only when the target or bump is in doubt.

```sh
mise run release <runtime|plugins|cli> <patch|minor>
```

| Bump    | When                               |
| ------- | ---------------------------------- |
| `minor` | a new feature or a breaking change |
| `patch` | anything else users receive        |
| `major` | ct declares 1.0 and runs it        |

Run it in the background: it takes many minutes. It is finished when it prints `Released and verified`. If it fails or is interrupted, do what it prints and rerun the same command; this is always safe. If it finished an earlier release instead, rerun it to release yours.

`cli` is `botlake` and `bl`. Releasing it leaves this machine's installed Botlake alone, and takes over an hour when the supervisor changed. To roll one back, follow `docs/engdocs/cli-release.md`.

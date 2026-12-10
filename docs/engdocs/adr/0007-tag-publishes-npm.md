# 7. An npm-v tag publishes the runtime from GitHub Actions

Status: accepted 10 December 2026. Implemented in [the publish workflow](../../../.github/workflows/publish.yml) and [its script](../../../scripts/publish-runtime.ts).

## Context

Releases were published from ct's machine with an `NPM_TOKEN` that bypassed 2FA, then tagged. npm is withdrawing direct publishing from such tokens. The release workflow spent several steps proving the token, and the tag recorded a release instead of causing it.

## Decision

- **The tag is the release.** Pushing `npm-vVERSION` publishes, with no approval step in GitHub or in `runtime-release`.
- **npm trusts the workflow, not a token.** Each package names this repository, `publish.yml` and the `npm` environment as its trusted publisher.
- **Checks run before the tag.** `runtime-release` still verifies the packed archives locally and tags only a commit that packs to the same bytes. GitHub repacks that commit, and the workflow then checks that npm serves the verified bytes.
- **The publishing job installs no dependencies**, because any code it runs could publish.

## Why

| Rejected | Reason |
| --- | --- |
| An npm token as a GitHub secret | It is long-lived, can leak, and is losing the right to publish. |
| Staged publishing | Someone must approve every package version with 2FA. |
| Running all checks in GitHub | They need macOS and Linux toolchains and a live lake, and already run before the tag. |

## Consequences

- Anyone who can push an `npm-v*` tag on a `main` commit can publish.
- A landed version can briefly be unpublished on `main`, and a failed publish leaves a tag behind. The job can be rerun; wrong code needs a new version.
- Renaming `publish.yml`, the environment or the repository breaks publishing until each package is trusted again.
- A new package needs one manual publish first.

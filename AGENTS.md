## Tech stack

- Bun TypeScript project using oxfmt and oxlint. Authored Core, extensions and plugins use Effect; scripts and tests stay TypeScript with Zod.
- Keep unit tests within 20 ms each, with no exceptions. Slow unit tests are allowed only by path while developing, not in a landing; blackbox tests are a separate suite that verifies the system as a user would.

## Package seam

- Core runs lakes; extensions own domains, configuration and assets. Core stays extension-independent.
- Cross-package imports use declared dependencies and public exports; relative imports stay within a package. Preserve Oxlint's `no-restricted-imports` boundary.
- Extension imports stay inert. Consumers explicitly select extensions and prerequisites; installation never activates them.

## Development setup

Run `mise run bootstrap` in a new checkout for the pinned toolchain, root Bun workspace install and built CLIs. `wktree add` runs this when the canonical checkout has `.wktree.toml`. `mise tasks` lists every task.

Use one supported way per job: `mise run format`, `mise run lint`, `mise run types`, `mise run build`, and `mise run test:path -- <path>` for a local unit test while developing. Run `mise run verify` for deterministic checks. On the shared agent host, full suites require `qlock exec --lock /tmp/agent-cpu.lock -w 1800 -- mise run verify` (or `test:unit` / `test:blackbox`); do not reacquire a held lock.

For an editor or agent LSP client, start the workspace Effect TypeScript server with `mise exec -- bun run effect-tsgo tsc --lsp --stdio`.

After landing a change to `bun.lock`, run `mise exec -- bun install --frozen-lockfile` in the main checkout before restarting any lake that loads from it.

## Development cycle

1. Build (make it work).
2. Refactor (remove cruft and needless code, improve readability, minimise abstractions).
3. Smoke test against a real disposable db; documented seeding scripts may live in VCS.
4. Fix and return to step 1 as needed.
5. Keep only fast unit tests and blackbox tests; run slow unit tests by path only while developing.
6. Align and prune docs.

If a listed check fails, flakes or covers only part of the repo, or another check is needed, stop. Report the command, output and action to the task's lead contact and wait; do not suppress, skip, substitute another command or retry until green. After rebasing, obtain a reviewer-seat pass for Effect and check/release changes, address findings, then run the locked verify once before landing.

Land, release or publish with the `release` skill. A change npm users will notice lands with its `CHANGELOG.md` entry under `## Unreleased`. One that `botlake` or `bl` users will notice lands with its entry in the undated first release of `cli/changelog.json`, numbered above `cli/VERSION` with `"commit": "unreleased"`, followed by `mise exec -- bun run changelog:generate`; the release sets the version, date and commits.

## Doc guidance

- Best docs are no docs; build on good DDD with well structured modules and folders.
- Keep maintainer docs in `docs/engdocs/`, indexed by [docs/engdocs/index.md](docs/engdocs/index.md). The rest of `docs/` is user-facing, indexed by [docs/index.md](docs/index.md).
- Extension-specific user guidance belongs in that extension's `README.md`.
- Keep indexes to links; only the user index needs a brief introduction to Botlake and extension authoring.
- Docs go stale, so each must earn its place: summarise, point at the code, and delete what the code or a README already says.
- Record the why of a significant decision as a short ADR in `docs/engdocs/adr/NNNN-title.md`: status, context, decision, why, consequences. Include decisions approved ahead of implementation, and leave accepted ADRs as written; a later change gets its own ADR.

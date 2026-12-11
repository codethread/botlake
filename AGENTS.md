## Tech stack

- Bun typescript project using oxfmt and oxlint.
- New code in Core, extensions and plugins uses Effect. Scripts and tests stay plain TypeScript with Zod.
- Write unit tests to help shape and validate, delete once finished. Keep one only for critical behaviour, or complex synchronous code that blackbox tests can't cover well.
- Write blackbox tests to verify the system as a user would.
- Load the `effect` skill before writing or reviewing Effect code.

## Package seam

- Core runs lakes; extensions own domains, configuration and assets. Core stays extension-independent.
- Cross-package imports use declared dependencies and public exports; relative imports stay within a package. Preserve Oxlint's `no-restricted-imports` boundary.
- Extension imports stay inert. Consumers explicitly select extensions and prerequisites; installation never activates them.

## Development setup

Run `mise run bootstrap` in a new checkout for the pinned toolchain, the root Bun workspace install and agent skills; it skips the Rust build, which unit tests, types and lint don't need. Run `mise run build:cli` when you need the CLIs in `out/`; `setup`, `install` and `test:blackbox` build their own. `wktree add` runs bootstrap for you when the canonical checkout has `.wktree.toml`. `mise tasks` lists every task.

There is one command per job: `mise run format`, `lint`, `types` and `build`. `mise run verify` runs every check; run it once before landing. While developing, `mise run test:path -- <path>` runs one unit test.

For an editor or agent LSP client, start the workspace Effect TypeScript server with `mise exec -- bun run effect-tsgo tsc --lsp --stdio`.

After landing a change to `bun.lock`, run `mise exec -- bun install --frozen-lockfile` in the main checkout before restarting any lake that loads from it.

## Development cycle

1. build (make it work)
2. refactor (remove cruft, needless code, improve readability, minimise abstractions)
3. smoke test against a real disposable db (you can may build up seeding scripts in VCS to help, keep them well documented)
4. fix -> back to `1` as needed
5. delete tests
6. align and prune docs

Land, release or publish with the `release` skill. A change npm users will notice lands with its `CHANGELOG.md` entry under `## Unreleased`. One that `botlake` or `bl` users will notice lands with its entry in the undated first release of `cli/changelog.json`, numbered above `cli/VERSION` with `"commit": "unreleased"`, followed by `mise exec -- bun run changelog:generate`; the release sets the version, date and commits.

## Doc guidance

- best docs are no docs, build on good DDD with well structured modules and folders.
- Keep maintainer docs in `docs/engdocs/`, indexed by [docs/engdocs/index.md](docs/engdocs/index.md). The rest of `docs/` is user-facing, indexed by [docs/index.md](docs/index.md).
- Extension-specific user guidance belongs in that extension's `README.md`.
- Keep indexes to links; only the user index needs a brief introduction to Botlake and extension authoring.
- Docs go stale, so each must earn its place: summarise, point at the code, and delete what the code or a README already says.
- Record the why of a significant decision as a short ADR in `docs/engdocs/adr/NNNN-title.md`: status, context, decision, why, consequences. Include decisions approved ahead of implementation, and leave accepted ADRs as written; a later change gets its own ADR.
- Changes to this file need ct's approval of the exact diff before they land.

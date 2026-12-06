# Release the CLIs

The compiled Bun `botlake` and Rust `bl` binaries share the version in [`cli/internal/app/VERSION`](../../cli/internal/app/VERSION). The `bl` crate is not published; its Cargo package version is not the CLI release version. The supervisor is `botlake start`, not a third executable. CLI tags use `vVERSION`; npm Core and extension versions are independent.

1. Work on a release branch. Check existing tags and releases before choosing a version. Update `cli/internal/app/VERSION` and curate `cli/changelog.json`, run `bun run changelog:generate`, and commit the candidate.
2. Verify the candidate:

   ```sh
   bun run build:cli
   bun run check
   bun run check:go
   bun run check:rust
   cargo test --manifest-path cli/Cargo.toml --workspace --locked
   bun run test:botlake
   bun run test
   bun run test:go-pairings
   BOTLAKE_SUPERVISOR=bun BOTLAKE_ADMIN=bun bun scripts/supervisor-parity.ts
   BOTLAKE_SUPERVISOR=bun BOTLAKE_ADMIN=go bun scripts/supervisor-parity.ts
   BOTLAKE_SUPERVISOR=go BOTLAKE_ADMIN=bun bun scripts/supervisor-parity.ts
   ```

   Also run the [supervisor checks outside the suites](development.md#supervisor-checks-outside-the-suites). Blackbox tests use packed dependencies and disposable SQLite databases. Before tagging, extract `git archive HEAD` into a clean directory outside any checkout. With the pinned native toolchains on `PATH`, build from that archive **without** installing the root workspace:

   ```sh
   (cd cli/botlake && bun install --frozen-lockfile --ignore-scripts)
   bun scripts/build-cli.ts
   install -d "$prefix/bin"
   install -m 755 out/botlake out/bl "$prefix/bin"
   "$prefix/bin/botlake" --version | jq -e --arg version "$(cat cli/internal/app/VERSION)" \
     '.cli_version == $version and .cli_build_id == "development"'
   bun scripts/installed-cli-smoke.ts "$prefix/bin"
   ```

   Set `prefix` to a disposable absolute install prefix. The build compiles the locked Cargo workspace, stages its target-specific `botlake_node` cdylib as `botlake-native.node`, then embeds it in `botlake` with bytecode and cwd autoload disabled. `bl` supplies the build ID for both `botlake` and the uninstalled `out/botlake-go` reference (`development` in a plain archive). Check the version against `cli/internal/app/VERSION`. Before tagging, soak the installed archive binaries for 24 hours from a bootstrapped checkout: `bun scripts/supervisor-soak.ts "$prefix/bin/botlake" "$prefix/bin/botlake" 86400 REPORT.json` must report a pass. Build and smoke each shipping architecture natively; on macOS verify the final installed signature with `codesign --verify --strict`. Never use the host service for the smoke.

3. Integrate and push the verified candidate. Create an annotated `vVERSION` tag at that exact commit, push the tag, and create the GitHub release with curated notes. A draft release may stay unpublished while verifying the formula.
4. Download the tagged source archive and calculate its checksum:

   ```sh
   version=0.2.0
   state=$(mktemp -d)
   curl -fL "https://github.com/codethread/botlake/archive/refs/tags/v${version}.tar.gz" \
     -o "$state/botlake.tar.gz"
   shasum -a 256 "$state/botlake.tar.gz"
   ```

5. Set `Formula/botlake.rb` to that exact URL and SHA-256. Leave the live formula on its existing Go recipe until it points at a release that ships the Bun supervisor. For the release that retires Go:

   - Remove the `go` build dependency and reference build together. Keep Rust build-only and Bun for both build and runtime (runner, eval and installs). Use the archive procedure above with the retired reference step removed; do not install the root workspace. Supply checksum-pinned resources for the isolated supervisor lockfile, patch and Cargo sources, or verified per-platform release artifacts; a frozen lockfile alone is not an offline build.
   - Replace the separate `go build`/`cargo install` calls with the matching release build driver; install only `out/botlake` and `out/bl` into `bin`. Keep the existing `opt_bin/"botlake", "start"` service command and `std_service_path_env`. Do not install or select a global Core.
   - Run Ruby syntax and Homebrew style checks and test the actual formula install. Retain both version/help and completion assertions; also exercise the installed addon and a disposable lake under the service `PATH` with the installed-artifact smoke. A successful `--version` alone does not load the addon.

6. Commit and push the formula update to the default branch, which is also the `codethread/botlake` tap. Publish the draft release if used. Never replace a published tag or archive to correct a release; publish a new version instead. Remove disposable smoke state after stopping its supervisor.

The formula update follows the tag because its checksum describes that tagged archive. Users install the formula from the tap's default branch, not from inside the release archive. See [installation](../../README.md#install-with-homebrew) for the public commands and explicit supervisor-restart guidance.

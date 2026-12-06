# Release the CLIs

The Go `botlake` and Rust `bl` binaries share the version in [`cli/internal/app/VERSION`](../../cli/internal/app/VERSION). The `bl` crate is not published; its Cargo package version is not the CLI release version. The supervisor is `botlake start`, not a third executable. CLI tags use `vVERSION`; npm Core and extension versions are independent.

1. Work on a release branch. Check existing tags and releases before choosing a version. Update `cli/internal/app/VERSION` and curate `cli/changelog.json`, run `bun run changelog:generate`, and commit the candidate.
2. Verify the candidate:

   ```sh
   bun run build:cli
   bun run check
   bun run check:go
   bun run check:rust
   cargo test --manifest-path cli/Cargo.toml --workspace --locked
   bun run test
   ```

   Blackbox tests use packed dependencies and disposable SQLite databases. Before tagging, extract `git archive HEAD` for the committed candidate and build its CLIs without installing the Bun workspace:

   ```sh
   # In the extracted source tree, with the repository's toolchains on PATH:
   mkdir -p out
   go -C cli build -trimpath -o "$PWD/out/botlake" ./cmd/botlake
   cargo install --locked --path cli/bl --bin bl --root "$PWD/out/rust" --no-track
   install -m 755 out/rust/bin/bl out/bl
   ```

   Check both binaries report the candidate's `cli_version`, then initialize, start, invoke, evaluate and restart a disposable lake without `BL_CORE` or a checkout on the runtime path. Keep the smoke supervisor isolated with a temporary `BL_HOME`; never restart the host supervisor to verify a release.

3. Integrate and push the verified candidate. Create an annotated `vVERSION` tag at that exact commit, push the tag, and create the GitHub release with curated notes. A draft release may stay unpublished while verifying the formula.
4. Download the tagged source archive and calculate its checksum:

   ```sh
   version=0.2.0
   state=$(mktemp -d)
   curl -fL "https://github.com/codethread/botlake/archive/refs/tags/v${version}.tar.gz" \
     -o "$state/botlake.tar.gz"
   shasum -a 256 "$state/botlake.tar.gz"
   ```

5. Set `Formula/botlake.rb` to that exact URL and SHA-256. Update the build recipe in the same formula change that first points to an archive with `cli/bl/Cargo.toml`: keep the Go build for `botlake`, remove the Go build for `bl`, and add the following build dependency and locked Cargo install. Run the Cargo command from the archive root, outside the recipe's `cd "cli"` block. `std_cargo_args` passes `--locked` and installs the release binary into `bin` under the formula prefix.

   ```ruby
   depends_on "rust" => :build
   # In def install, from the archive root:
   system "cargo", "install", *std_cargo_args(path: "cli/bl"), "--bin", "bl", "--no-track"
   ```

   Keep Go build-only and Bun a runtime dependency. The formula does not install the root Bun workspace. Check Ruby syntax and Homebrew style, run the formula's install recipe against the downloaded archive, and verify both commands report the tagged version. Verify the generated service runs `botlake start` with Bun on its `PATH`; do not start the host service.

6. Commit and push the formula update to the default branch, which is also the `codethread/botlake` tap. Publish the draft release if used. Never replace a published tag or archive to correct a release; publish a new version instead. Remove disposable smoke state after stopping its supervisor.

The formula update follows the tag because its checksum describes that tagged archive. Users install the formula from the tap's default branch, not from inside the release archive. See [installation](../../README.md#install-with-homebrew) for the public commands and explicit supervisor-restart guidance.

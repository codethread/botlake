# Release the CLIs

The `botlake` (Bun) and `bl` (Rust) executables share the version in [`cli/internal/app/VERSION`](../../cli/internal/app/VERSION). The `bl` crate is not published; its Cargo package version is not the CLI release version. CLI tags use `vVERSION`; npm Core and extension versions are independent.

1. Work on a release branch. Check existing tags and releases before choosing a version. Update `cli/internal/app/VERSION` and curate `cli/changelog.json`, run `bun run changelog:generate`, and commit the candidate.
2. Verify the candidate with `mise run verify`, which also builds the CLIs into `out/`, then run the [supervisor checks](#supervisor-checks). Qualify the exact commit you will tag; results from an earlier commit or from before a merge do not carry over.
3. Build from an archive. Extract `git archive HEAD` into a clean directory outside any checkout. With the pinned toolchains on `PATH` and `prefix` set to a disposable absolute path, run from that directory, without installing the root workspace:

   ```sh
   (cd cli/botlake && bun install --frozen-lockfile --ignore-scripts)
   bun scripts/build-cli.ts
   install -d "$prefix/bin"
   install -m 755 out/botlake out/bl "$prefix/bin"
   "$prefix/bin/botlake" --version # expect this release's cli_version
   bun scripts/installed-cli-smoke.ts "$prefix/bin"
   ```

   An archive build reports `development` as its `cli_build_id`. Build and smoke each shipping architecture natively. On macOS, check both installed files with `codesign --verify --strict`. Never use the host service for the smoke.

4. From a bootstrapped checkout, soak the installed archive binaries for 24 hours. Use a fresh report path:

   ```sh
   bun scripts/supervisor-soak.ts "$prefix/bin/botlake" "$prefix/bin/botlake" 86400 REPORT.json
   ```

   Only a final report with verdict `pass` and exit status 0 counts, not elapsed time or a live sample journal.

5. Integrate and push the verified candidate. Create an annotated `vVERSION` tag at that exact commit, push the tag, and create the GitHub release with curated notes. A draft release may stay unpublished while verifying the formula.
6. Download the tagged source archive and calculate its checksum:

   ```sh
   version=0.2.0
   state=$(mktemp -d)
   curl -fL "https://github.com/codethread/botlake/archive/refs/tags/v${version}.tar.gz" \
     -o "$state/botlake.tar.gz"
   shasum -a 256 "$state/botlake.tar.gz"
   ```

7. Set `Formula/botlake.rb` to that exact URL and SHA-256. Keep compilers build-only and Bun a runtime dependency; the formula does not install the root Bun workspace. Check Ruby syntax and Homebrew style, run the formula's install recipe against the downloaded archive, and verify both commands report the tagged version. Run the installed-artifact smoke on the result: `--version` alone does not load the native addon. Verify the generated service runs `botlake start` with Bun on its `PATH`; do not start the host service.
8. Commit and push the formula update to the default branch, which is also the `codethread/botlake` tap. Publish the draft release if used. Never replace a published tag or archive to correct a release; publish a new version instead. Remove disposable smoke state after stopping its supervisor.

The formula update follows the tag because its checksum describes that tagged archive. Users install the formula from the tap's default branch, not from inside the release archive. See [installation](../../README.md#install-with-homebrew) for the public commands and explicit supervisor-restart guidance.

## First release with the Bun supervisor

The live formula builds Go from the last tag. Leave that recipe alone until it points at a tag that ships the Bun supervisor, then change it in the same commit:

- Build both executables from source with the release build driver and install only `out/botlake` and `out/bl`. Remove the Go dependency; the driver must no longer build the Go reference.
- Supply checksum-pinned npm and Cargo sources for an offline build. A frozen lockfile alone still downloads them.
- Keep the service command and its `PATH`. Replace the `botlake completions zsh` assertion with checks of `botlake --completions zsh` and `bl --completions zsh`.

## Supervisor checks

`mise run verify` does not cover these. Also run them when changing the supervisor, its adapters or the Rust crates:

```sh
bun run test:compat # released peers; needs their tags and registry access
(cd cli/botlake && bun run test:contract)
(cd cli/botlake/test/contract && BOTLAKE_QUIET_CONTRACT=1 bun test transport/quiet.test.ts) # 310 s of silence
bash cli/botlake/test/standalone-lake-host-contract.sh
bun cli/botlake/test/contract/custody/run.ts # addon from source and embedded
bun cli/crates/custody/proof/run.ts # custody stays the only reaper
```

On Linux, use a non-root container with a reaping init.

# Release the CLIs

The `botlake` (Bun) and `bl` (Rust) executables share the version in [`cli/VERSION`](../../cli/VERSION). The `bl` crate is not published; its Cargo package version is not the CLI release version. CLI tags use `vVERSION`; npm Core and extension versions are independent.

Homebrew builds both executables from source on the user's machine; there are no prebuilt binaries or bottles. `botlake` embeds the Bun that compiles it, so qualify with Homebrew's Bun and Rust rather than only the versions mise pins. For 0.4.0 that means Bun 1.4.5 and Rust 1.100.1 on native macOS arm64. Requalify if Homebrew moves to another Bun before the release.

1. Work on a release branch. Check existing tags and releases before choosing a version. Update `cli/VERSION` and curate `cli/changelog.json`, run `bun run changelog:generate`, and commit the candidate.
2. Verify the candidate with `mise run verify`, which also builds the CLIs into `out/`, then run the [supervisor checks](#supervisor-checks). Qualify the exact commit you will tag; results from an earlier commit or from before a merge do not carry over.
3. Build from an archive. Extract `git archive HEAD` into a clean directory outside any checkout. With Homebrew's Bun and Rust first on `PATH` and `prefix` set to a disposable absolute path, run from that directory, without installing the root workspace:

   ```sh
   (cd cli/botlake && bun install --frozen-lockfile --ignore-scripts)
   bun scripts/build-cli.ts
   install -d "$prefix/bin"
   install -m 755 out/botlake out/bl "$prefix/bin"
   "$prefix/bin/botlake" --version # expect this release's cli_version
   bun scripts/installed-cli-smoke.ts "$prefix/bin"
   ```

   An archive build reports `development` as its `cli_build_id`. Build and smoke each shipping architecture natively; do not cross-compile. On macOS the build leaves both files ad hoc signed, with no Developer ID or notarization, and the smoke checks them with `codesign --verify --strict`. Never use the host service for the smoke.

4. From a bootstrapped checkout, soak the installed archive binaries for 24 hours. Use a fresh report path:

   ```sh
   bun scripts/supervisor-soak.ts "$prefix/bin/botlake" 86400 REPORT.json
   ```

   The matching `bl` must sit beside `botlake`. Only a final report with verdict `pass` and exit status 0 counts, not elapsed time or a live sample journal.

5. Integrate and push the verified candidate. Create an annotated `vVERSION` tag at that exact commit, push the tag, and create the GitHub release with curated notes. Record its provenance there: the commit, platform, Bun and Rust versions, checks run and soak verdict. A draft release may stay unpublished while verifying the formula.
6. Download the tagged source archive and calculate its checksum:

   ```sh
   version=$(cat cli/VERSION)
   state=$(mktemp -d)
   curl -fL "https://github.com/codethread/botlake/archive/refs/tags/v${version}.tar.gz" \
     -o "$state/botlake.tar.gz"
   shasum -a 256 "$state/botlake.tar.gz"
   ```

7. Set `Formula/botlake.rb` to that exact URL and SHA-256. Keep compilers build-only and Bun a runtime dependency; the formula does not install the root Bun workspace. Check Ruby syntax and Homebrew style, run the formula's install recipe against the downloaded archive, and verify both commands report the tagged version. Run the installed-artifact smoke on the result: `--version` alone does not load the native addon. Verify the generated service runs `botlake start` with Bun on its `PATH`; do not start the host service.
8. Commit and push the formula update to the default branch, which is also the `codethread/botlake` tap. Publish the draft release if used. Never replace a published tag or archive to correct a release; publish a new version instead. Remove disposable smoke state after stopping its supervisor.

The formula update follows the tag because its checksum describes that tagged archive. Users install the formula from the tap's default branch, not from inside the release archive. See [installation](../../README.md#install-with-homebrew) for the public commands and explicit supervisor-restart guidance.

## Build the Homebrew dependency resource

Homebrew compiles the two executables locally. The tagged source provides the CLI code, lockfiles and XState patch. One immutable release asset provides the locked Rust and npm dependency sources for a network-free build. It contains neither Botlake executable.

Before tagging, rehearse on macOS arm64 with an archive of the candidate. Use a short temporary path for Unix sockets:

```sh
export PATH="$(brew --prefix rust)/bin:$(brew --prefix oven-sh/bun/bun)/bin:$PATH"
state=$(mktemp -d /private/tmp/bl-brew.XXXXXX)
p=scripts/release/homebrew
git archive --prefix=botlake/ HEAD | gzip -n > "$state/source.tar.gz"
bundle=$(bun "$p/bundle.ts" "$state/source.tar.gz" "$state")
bun "$p/smoke.ts" "$state/source.tar.gz" "$bundle"
```

After pushing the tag, repeat with a new empty directory and **the downloaded tag archive** from step 6 instead of the local archive. The asset records the archive's checksum. Upload it under the generated basename without replacing an existing asset. Render the formula with the published URLs and verified checksums:

```sh
tag=v$(cat cli/VERSION)
gh release upload "$tag" "$bundle"
bun "$p/render.ts" "$tag" "$bundle" > "$state/botlake.rb"
ruby -c "$state/botlake.rb"
```

Test the rendered formula in an isolated tap before installing it on a host that serves lakes. A draft release's assets are not public. Keep the default tap formula on its prior recipe until the tagged source, public asset and install have been verified.

## Roll back

Never move or replace a tag. Revert the formula commit on the default branch, which restores the previous URL, checksum and recipe together, then publish a fixed version. `brew upgrade` does not downgrade, so anyone already on the bad version must reinstall. If a supervisor from the previous release is still running, leave it running and reinstall only the commands; both releases speak protocol 1. Otherwise finish active work first, because stopping the supervisor ends its managed processes:

```sh
brew services stop codethread/botlake/botlake # or botlake stop, if you started it yourself
brew update
brew uninstall codethread/botlake/botlake
brew install codethread/botlake/botlake
```

Then start the supervisor if you stopped it, and each lake from the environment it needs. The supervisor does not own lake databases or dependencies, so neither needs to change. Going from 0.4.0 back to 0.3.5 also restores its single completion script; regenerate it as that version's `botlake --help` describes.

## Supervisor checks

`mise run verify` does not cover these. Also run them when changing the supervisor, its adapters or the Rust crates:

```sh
bun run test:compat # released bl and Core; needs their tags and registry access
bun run test:compat --legacy-go-admin # released v0.3.5 Go admin; also needs Go, which mise does not pin
(cd cli/botlake && bun run test:contract)
(cd cli/botlake/test/contract && BOTLAKE_QUIET_CONTRACT=1 bun test transport/quiet.test.ts) # 310 s of silence
bash cli/botlake/test/standalone-lake-host-contract.sh
bun cli/botlake/test/contract/custody/run.ts # addon from source and embedded
bun cli/crates/custody/proof/run.ts # custody stays the only reaper
```

On Linux, use a non-root container with a reaping init.

# Release the CLIs

The `botlake` (Bun) and `bl` (Rust) executables share the version in [`cli/VERSION`](../../cli/VERSION). The `bl` crate is not published; its Cargo package version is not the CLI release version. CLI tags use `vVERSION`; npm Core and extension versions are independent.

Homebrew builds both executables from source on the user's machine; there are no prebuilt binaries or bottles. `botlake` embeds the Bun that compiles it, so qualify with Homebrew's Bun and Rust rather than only the versions mise pins. For 0.4.0 that means Bun 1.4.5 and Rust 1.100.1 on native macOS arm64. Requalify if Homebrew moves to another Bun before the release.

## Qualify the candidate

1. On a release branch, choose an unused version, update `cli/VERSION` and curate `cli/changelog.json`. Run `bun run changelog:generate`. Complete review and integrate the release preparation **without changing the live tap formula**. Record the integrated commit you intend to tag. Work in a clean checkout of that commit for the remaining steps. A rebase or merge is not the commit tested before it.
2. Run `mise run verify` and the [supervisor checks](#supervisor-checks). Build the same way the formula will: the archive contains the source, lockfiles and the XState patch; a separately checksummed asset contains the locked npm and Cargo dependency sources. Neither asset contains Botlake executables. On the shipping architecture:

   ```sh
   export PATH="$(brew --prefix rust)/bin:$(brew --prefix oven-sh/bun/bun)/bin:$PATH"
   state=$(mktemp -d /private/tmp/bl-brew.XXXXXX)
   p=scripts/release/homebrew
   git archive --prefix=botlake/ HEAD | gzip -n > "$state/source.tar.gz"
   bundle=$(bun "$p/bundle.ts" "$state/source.tar.gz" "$state")
   bun "$p/smoke.ts" "$state/source.tar.gz" "$bundle" "$state/bin"
   ```

   The smoke builds offline without a root workspace install. It verifies ad hoc signatures, the embedded Bun version, both CLIs and completions, and exercises a disposable lake with the installed addon. An archive build reports `development` as its build ID. The optional final argument must name a new directory; it retains the exact pair that passed.

3. Soak that pair from the bootstrapped checkout. Use a fresh report path, record the commit and launch hashes, and preserve them with the final report. Never use the host service for a test.

   ```sh
   (cd "$state/bin" && shasum -a 256 botlake bl) > "$state/launch.sha256"
   bun scripts/supervisor-soak.ts "$state/bin/botlake" 86400 "$state/day.json"
   ```

   **Do not tag on elapsed time.** Require exit 0, a terminal day verdict of `pass`, at least 86,400 seconds of steady workload, no errors, and artifact hashes matching the launch record. If these checks fail, preserve the failure and keep the live formula unchanged.

## Publish the sources, then update the tap

1. Create an annotated `vVERSION` tag on the exact qualified commit and push that tag. Do not select a newer main tip. Prepare the GitHub release notes with the commit, platform, toolchain, check results and soak verdict. No Developer ID, notarization or signed prebuilt binary is part of this release.
2. Generate the immutable dependency asset **again from GitHub's tagged archive**, not from your local archive. Use a new empty directory; the manifest records the archive's SHA-256.

   ```sh
   state=$(mktemp -d /private/tmp/bl-tag.XXXXXX)
   tag=v$(cat cli/VERSION)
   curl -fsSL "https://github.com/codethread/botlake/archive/refs/tags/$tag.tar.gz" -o "$state/source.tar.gz"
   bundle=$(bun "$p/bundle.ts" "$state/source.tar.gz" "$state")
   bun "$p/smoke.ts" "$state/source.tar.gz" "$bundle"
   ```

3. Upload the asset under its generated basename and publish the release. If using a draft, publish it **before** trying the public asset URL. Never replace a published tag or asset. Render the formula from the verified archives, then fetch and verify both public URLs and checksums:

   ```sh
   gh release upload "$tag" "$bundle"
   bun "$p/render.ts" "$tag" "$bundle" > "$state/botlake.rb"
   ruby -c "$state/botlake.rb"
   ```

4. Use an isolated macOS arm64 Homebrew install and a disposable tap to run the actual rendered formula: check style, `brew install --build-from-source`, `brew test` and `bun scripts/installed-cli-smoke.ts` against its installed bin directory. Verify the service definition; do not start it on a serving host. Only after these checks, commit and push the rendered `Formula/botlake.rb` to the default branch, also the `codethread/botlake` tap. Users [install the formula](../../README.md#install-with-homebrew) from that branch. Changing it does not restart their supervisor.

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

# Replace or recover a source-linked lake

Use this runbook for a lake linked to a Botlake source checkout. Its next start uses that checkout, not the worktree that passed verification. Do not change the supervisor, the other lakes, or the package pins.

## Before the window

1. Have the operator approve the candidate, the window, and who may revert. Use an independent terminal with Git, the pinned Bun from `mise`, and the installed `botlake` CLI. Set `SOURCE` to the absolute Botlake source checkout, `WS` to the absolute lake workspace, and export `BL_HOME` with the intended supervisor home. Both the installed CLI and the running supervisor must include the fix that keeps the lake’s launch environment on restart. Check `cli_version` from `botlake --version` and `botlakeVersion` from `botlake status` against the [CLI changelog](../../cli/CHANGELOG.md). For source builds, confirm both binaries were built from revisions containing the fix; matching version strings do not prove this. If you cannot confirm both, abort the cutover. A supervisor upgrade is a separate maintenance operation. The recovery steps below do not need `bl` or a working target lake.
2. Identify `GOOD` as the last known-good source commit and `BAD` as the candidate landing to revert if needed. For a stack, agree which commits to revert newest-first. Keep the old sources and lock in Git; confirm a frozen install can read the required packages. Stop concurrent landings and open no new agent sessions during the window.
3. Drain the target’s agents and writes. Save `botlake inspect` and `botlake lake list` output outside the lake, including sibling paths and generations, pending invocations and custody. Recheck immediately before restarting; abort if the target still has unsettled work, active custody, or a custody fault. Don’t stop the supervisor or cancel unrelated processes.
4. Save `botlake lake info --workspace "$WS"` and read known node and Mail sentinels. Record the current database ID and make a consistent backup in a private directory outside the checkout. Record any committed writes after the backup for the recovery check. Don’t copy the SQLite file with `cp` while it may have uncheckpointed WAL writes.

   ```sh
   # BACKUP is an absolute path to a new file in the private backup directory.
   (cd "$SOURCE" && WS="$WS" BACKUP="$BACKUP" mise exec -- bun -e '
     import { Database } from "bun:sqlite";
     using db = new Database(`${process.env.WS}/.botlake/world.db`, { readonly: true });
     console.log(db.query("SELECT lake_id FROM lake_metadata WHERE singleton = 1").get());
     db.run("VACUUM INTO ?", [process.env.BACKUP]);
   ')
   ```

## Replace only the target

1. In `SOURCE`, take the verified candidate and run `mise exec -- bun install --frozen-lockfile` before starting or restarting any lake.
2. Run preflight from `SOURCE`. It checks that the target’s Core link and the runner file the supervisor would launch resolve into this checkout. It imports the actual configuration without activating it. If the install or preflight fails, don’t restart.

   ```sh
   (cd "$SOURCE" && mise exec -- bun --no-install scripts/core-cutover-preflight.ts "$WS")
   ```

   Check that `git -C "$SOURCE" rev-parse HEAD` is the authorized candidate.

3. Recheck that the installed CLI and the running supervisor both contain the restart fix. An old supervisor can start the lake with an empty launch environment when called by a new CLI, and an old CLI still sends the caller’s environment. If either side is unverified, don’t restart. Otherwise run `botlake lake restart --workspace "$WS"`. If ready, check the receipt below before reopening admission. If activation fails, leave the target down and follow **Recover**. Don’t retry the same candidate.

## Recover without the failed lake

1. From the control terminal, use `botlake lake list` and `botlake inspect` to confirm the target was withdrawn and siblings are ready. Copy the target’s log out of `$BL_HOME/lake-crashes`; only the last three are kept. If the candidate is still serving but fails the receipt, have the operator stop just that target with `botlake lake stop --workspace "$WS"` before recovery. Stay in the maintenance window.
2. Have the authorized operator revert the candidate in `SOURCE`: `git revert --no-edit "$BAD"`. Check `git diff --exit-code "$GOOD" HEAD --` for the rehearsed single-landing rollback. If later changes, conflicts, or a missing known-good revision prevent that check, stop and have the operator settle the revert; do not reset a shared checkout.
3. Run `mise exec -- bun install --frozen-lockfile` in `SOURCE` and repeat preflight before starting the target. If the frozen install or preflight fails, keep the target down and escalate. Do not change the lock, add overrides, or switch to a detached package version.
4. Set the target’s intended launch environment in the control terminal, then run `botlake lake start --workspace "$WS"`. This starts only the now-stopped target with the terminal’s environment, pointed at the same `.botlake/world.db`. **Do not restore the backup over it.** This is source recovery; restoring a database is a separate decision that can discard writes.

### Receipt before reopening admission

- `botlake inspect` and `botlake lake list`: target ready with a new generation, the same supervisor, and all siblings still available with their original generations.
- `botlake lake info --workspace "$WS"`: actual config and extension sources from the expected install, including the published UI. Inspect `bl --workspace "$WS" bins plan ui` without executing the UI bin.
- Query `lake_metadata.lake_id` again against the **current** DB; it must match the recorded ID. Read the same node and Mail IDs, for example `bl --workspace "$WS" node show "$NODE_ID"` and `bl --workspace "$WS" mail read "$MAIL_ID"` with the authorized identity. Confirm the recorded post-backup writes are still visible. If identity, provenance, sentinels or a sibling differs, keep maintenance in effect and report the discrepancy to the operator.

## What the rehearsal proves

[`core-cutover.test.ts`](../../tests/blackbox/core-cutover.test.ts) runs in every `mise run test:blackbox` from a clean, committed tree. It starts a source-neighbor fixture installed into the disposable source checkout and a `link:` consumer with a legacy local lease extension. It restores two independent SQLite copies from the [redacted dumps](../../tests/blackbox/fixtures/cutover/), not from any production path. The dumps retain the two offline backups’ schemas and a related historical Work record and Mail message from each; titles, identities, IDs, free text, timestamps and histories are redacted or removed. No active lease, run, wake, route, or cron job is carried over. The fixture omits empty legacy Activity tables; [Activity migration](activity-migration-trial.md) has a separate stopped rehearsal. When retiring R1, replace the legacy lease consumer with the confirmed Promise consumer without weakening these checks.

The test rehomes the bootstrapped isolated install into a disposable source checkout and adds `--offline` (no package registry on the test path) and `--ignore-scripts` (no clone hooks) to its Bun install. On a lock-changing commit, the linked consumer’s activation fails. After the revert, preflight detects the stale install’s missing Core link; a frozen install restores it. The test starts only the linked consumer and reads the copied node and Mail, a node written after backup, the durable wake, and the still-held lease. A native session-end observation releases the lease through the linked extension’s subscription. The source neighbor remains ready with the same generation. This proves recovery without contacting the failed lake, not authorization for a live restart.

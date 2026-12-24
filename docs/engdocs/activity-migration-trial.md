# Rehearse stopped Activity migration

Use only a privately owned, disposable, source-linked lake with synthetic data or an authorized stopped fixture copy. Keep the supervisor running but the target lake stopped during the migration. This is not a live cutover or a removal procedure.

1. Use a private directory outside Git with four distinct, canonical, owner-only subdirectories: the workspace (`WS`), `HOME`, `BL_HOME` and `TMPDIR`. The workspace's `.botlake` directory must also be owner-only. Link `.botlake/node_modules/@botlake/core` to the intended Core package, with its original runner. Use the same checkout-built supervisor binary for the supervisor and the tool, with the pinned Bun. Start the private supervisor with only the disposable target and a clean environment: set the three private directory variables and a minimal `PATH`, and do not inherit agent or workspace routing.
2. While the target is ready, save JSON from `botlake status`, top-level `botlake inspect`, `botlake lake status --workspace "$WS"` and `botlake lake info --workspace "$WS"`. Verify the private supervisor PID against the process you started. Verify the loaded config and extension origins and read known Batteries nodes and Mail sentinels. With no more calls or active custody, stop just that lake using `botlake lake stop --workspace "$WS"` and save its JSON reply. Confirm that `inspect` reports no members, in-flight calls or custody and `lake list` is empty; target `lake status` must now report `unknown workspace`. If a target, process, journal or owner is uncertain, stop the rehearsal.
3. Save `stopped.json` in the private root with these fields. The `*Status`, `readyInspect`, `lakeInfo` and `stopReply` values are the actual JSON objects captured above, not reconstructed entries. Hash the stopped database and, if nonempty, its WAL. The tool checks both under the write lock and rejects a nonempty rollback journal.

   | Field | Value |
   | --- | --- |
   | `version` | `1` |
   | `fixture` | `synthetic` or `authorized-legacy-copy` |
   | `home`, `tmp` | Canonical `HOME` and `TMPDIR` |
   | `hostStatus`, `readyInspect` | Private supervisor status and inspect |
   | `readyStatus`, `lakeInfo`, `stopReply` | Exact target status, loaded lake info and stop reply |
   | `coreSource` | Canonical `.botlake/node_modules/@botlake/core` target |
   | `databaseSha256` | Lowercase SHA-256 of `$WS/.botlake/world.db` |
   | `databaseWalSha256` | Lowercase SHA-256 of a nonempty `world.db-wal`, or `null` |

4. From the checkout run the tool with a new backup filename in the private root. It refuses an existing text directory or backup, a candidate schema, or a changed or active fixture. The supervisor reports are observations, not a lease. The tool also holds the runtime's runner lease, then takes a SQLite write lock and verifies the stopped snapshot again before changing the schema.

   ```sh
   mise exec -- bun --no-install scripts/activity-migrate.ts \
     --workspace "$WS" --receipt "$ROOT/stopped.json" \
     --botlake "$CHECKOUT/out/botlake" --backup "$ROOT/before.db"
   ```

   On success, `data` names the lake ID, backup and text directory and reports verified counts and payload bytes per day. A caught precommit failure leaves the old DB readable and removes only the text directory this invocation created. A killed process can leave that directory behind; the next attempt refuses it. Inspect the retained DB and backup before deciding how to recover. The tool never force-clears an existing directory.

## Restore the old pair

Stop the target again and verify custody. Do not restart between swapping the two parts. Move the candidate `world.db`, its sidecars and `world.db.text` together to an unused private location. Restore `world.db` from the consistent backup, with no candidate sidecars or text directory. This loses writes made after the migration switch, including Batteries nodes and Mail. Confirm the original database ID and legacy Activity FTS are back, then use the known legacy reader to check the original Batteries nodes and Mail sentinels and confirm a known post-switch write is absent. Leave the trial stopped.

[`activity-migrate.test.ts`](../../tests/blackbox/activity-migrate.test.ts) rehearses these checks on an owned private supervisor and synthetic source-linked fixture without an install, source revert or rollout.

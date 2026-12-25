# Move a lake to Activity retention

Core 0.19 and later with Agents refuses the old excerpt schema. An empty lake needs no conversion. For an existing lake, rehearse on a private backup first. Never run the operational configuration on the rehearsal copy. Jobs and plugins may contact real services.

Use the `npm-v0.19.1` release or a later compatible release for staging. Version 0.19.0 left obsolete expiry jobs and empty historical task filters. If a converted lake has not admitted any writes, restage from its original stopped backup. If it has admitted writes, preserve the whole new generation and reconcile from the old graph on a stopped copy. Never overwrite later writes.

## Prepare

- Coordinate writers, a quiet window and recovery. Check for active agents and in-flight calls with `botlake inspect`. Stop automatic restarts, upgrades and dashboard traffic before switching. A supervisor restart terminates managed processes.
- Install the version-checking plugins, dual-reader dashboard and compatible CLI and supervisor before activating the new runtime. Check the Core and extension versions loaded by each lake. Upgrade callers of `readActivity` to await it outside transactions.
- Decide on output retention and access before collecting new data. Inputs and results may contain secrets. Default visibility is seven days, with ninety days of detail. Physical removal is off and storage grows until a separate decision. Protect the whole backup and text directory.
- Record the database ID, releases, config, lockfile, active lakes, Batteries nodes and Mail sentinels, Activity event count and a known event ID. Check free space for the old set, the backup, two staged copies, SQLite temporary space and day files.

## Stage a copy

From the matching Botlake release checkout with its frozen dependencies installed, use a new private directory outside Git. Set `DB` to the absolute path of the source `world.db`. For a rehearsal the SQLite snapshot may be taken while the lake runs. For the actual switch **stop the target first**, verify it is absent and keep all writers stopped. Take a fresh snapshot and repeat the entire procedure. Never install a rehearsal copy.

```sh
umask 077
ROOT=$(mktemp -d)
export DB BACKUP="$(cd "$ROOT" && pwd -P)/snapshot.db"
mise exec -- bun -e '
  import { Database } from "bun:sqlite";
  using db = new Database(process.env.DB, { readonly: true });
  db.run("VACUUM INTO ?", [process.env.BACKUP]);
'
mise exec -- bun --no-install scripts/activity-stage.ts "$BACKUP"
```

The input must be an owner-only, standalone backup with no sidecars. The command works on a fresh copy, checks integrity and counts, migrates the old excerpts and verifies every text against its binding. It prints the new database and text directory paths, verified day totals, gap count and backup path. Empty or repeated-input end results become explicit gaps. No transcript is imported. If any check fails, do not install the staging directory.

## Switch and verify

Compare the receipt with the stopped source. Verify that each former `agents/activity-expire` job has one cancelled generation in `wake_history`, with all unrelated schedules unchanged. The new sweep takes over at startup. Check a known historical task through a retained `serves` edge. Task links, seat and repository reflect surviving graph metadata at conversion. Missing historical information stays unknown. Confirm the source has not changed. Keep the old set and its matching packages in a durable private location. With the lake still stopped, move the old database and its WAL, SHM and journal aside together. Keep the runner lock in place. Install the staged `world.db` with any corresponding sidecars and `world.db.text` as one set. Use the same filesystem for renames and preserve private permissions. Never mix files from different snapshots.

Start with the matching packages and original launch environment. Check identity, integrity, Batteries nodes and Mail, counts and representative IDs before admitting writes. Verify `bl agent activity status`, `show`, `search` and `totals`, then test the dashboard and a fresh hook. Back up the database **and all day files** from the same stopped window from now on.

On failure keep writers paused. Stop the target and move its entire new set aside. Restore the matching old database, sidecars, config and packages together. Recheck the original sentinels before reopening. Rollback to an earlier snapshot discards **every later write**, including Batteries nodes and Mail. If writes have resumed, preserve the new set and reconcile those writes before rolling back.

# Compare the Go and Bun supervisors

Both supervisors speak protocol version 1, so `bl` and either admin CLI work against either supervisor. Give each its own `BL_HOME` and its own copy of the lake: one database cannot be live under two supervisors. Never point either at `~/.botlake` or at a lake the host supervisor is serving.

## Build both

After [checkout setup](development.md#setup), `bun run build:cli` writes three executables to `out/`:

| File             | What it is                                   |
| ---------------- | -------------------------------------------- |
| `out/botlake`    | Bun supervisor and admin CLI, addon embedded |
| `out/botlake-go` | Go reference                                 |
| `out/bl`         | Rust client                                  |

`--version` reports the same `cli_build_id` for all three.

## Run each with its own home and database copy

Prepare one lake, seed it, stop it, then copy it once per supervisor. `cp -R` keeps the isolated install working because its links are relative. Copy a lake only while it is stopped, or copy `world.db` with `sqlite3 SRC ".backup DST"`. Keep the directory short: each home holds Unix sockets, whose paths have a length limit.

```sh
export TMPDIR=/tmp/claude
mkdir -p "$TMPDIR"
export out=$PWD/out cmp=$(mktemp -d "$TMPDIR/cmp.XXXXXX")
echo "$cmp" # Each new terminal needs out and cmp exported again
mkdir -p "$cmp/go-home" "$cmp/bun-home" "$cmp/ws"
"$out/botlake" init --workspace "$cmp/ws" --name cmp
# Seed it under either supervisor if you want data, then `lake stop` it.
cp -R "$cmp/ws" "$cmp/ws-go"
cp -R "$cmp/ws" "$cmp/ws-bun"
```

Start each supervisor in its own terminal, with `out` and `cmp` exported there, and wait for `{"ready":true}` from each:

```sh
BL_HOME="$cmp/go-home" "$out/botlake-go" start
BL_HOME="$cmp/bun-home" "$out/botlake" start
```

Start each copy, then compare the answers. Diff only when both calls succeeded: two failed calls print the same empty output.

```sh
BL_HOME="$cmp/go-home" "$out/botlake-go" lake start --workspace "$cmp/ws-go"
BL_HOME="$cmp/bun-home" "$out/botlake" lake start --workspace "$cmp/ws-bun"
BL_HOME="$cmp/go-home" "$out/bl" --workspace "$cmp/ws-go" node list > "$cmp/go.json" &&
  BL_HOME="$cmp/bun-home" "$out/bl" --workspace "$cmp/ws-bun" node list > "$cmp/bun.json" &&
  diff "$cmp/go.json" "$cmp/bun.json"
```

Always pass `--workspace` with the copy's path. A name or Git discovery can select another lake.

To try a mixed pairing, run the other admin against the same home, for example `BL_HOME="$cmp/go-home" "$out/botlake" status`. `status` has Go's shape on both, apart from PIDs, paths and build fields. The Bun supervisor adds `custodyFaults` only when a workspace's custody has faulted.

The Bun supervisor logs JSON lines on stderr and keeps the three most recent crash logs in `$BL_HOME/lake-crashes/`. Go deletes a crashed lake's log. The [intended divergences](../../cli/botlake/parity/divergences.json) list every other expected difference.

Stop both with `botlake stop` against each home, then remove `$cmp`.

## Read `botlake inspect`

`botlake inspect` is a read-only snapshot of a running Bun supervisor. It is not listed in `botlake -h`, which matches Go's help. Go has no such operation: the Go supervisor answers `unknown Botlake operation: inspect`, and the Go CLI rejects the command before connecting.

| Field | Shows |
| --- | --- |
| `runtime`, `runtimeVersion`, `supervisorBuildId`, `addonPath`, `pid`, `uptimeMs` | Which build is running and where its addon was extracted |
| `members[]` | Per lake: `state`, `generation`, `pid` (null once reaped), `recoveries`, `lastExit` and up to 16 `transitions` |
| `invocations` | `inFlight` total; a sample with `ageMs`, `phase`, `streaming` and `blockedOnReader` per call |
| `listener`, `upstream` | Open connections; lake exchanges `open` against `limit` (1,024) and `refused`; `bufferedBytes` queued in userspace |
| `custody` | `activeProcesses`, `faultedWorkspaces` and a sample of each |
| `logging` | `droppedLines`, `lastWriteError`, `bufferedBytes` for stderr |
| `memory` | `rss`, `heapUsed`, `external`, `arrayBuffers` in bytes; they overlap, so do not add them |

Samples hold at most 64 entries. Members, invocations and custody processes report an omitted count, and faulted workspaces a total, so truncation is visible.

## Automated comparisons

Run these from the repository root under the CPU lock: `qlock exec --lock /tmp/agent-cpu.lock -w 900 -- COMMAND`.

The parity tool replays scripted wire, lifecycle, CLI and custody sessions captured from Go (`cli/botlake/test/vectors/CATEGORY/go.json`). Each category gets a fresh fixture with its own home and database. It reports every difference that [`divergences.json`](../../cli/botlake/parity/divergences.json) does not allow.

```sh
BOTLAKE_SUPERVISOR=bun BOTLAKE_ADMIN=bun bun scripts/supervisor-parity.ts        # all categories
BOTLAKE_SUPERVISOR=bun BOTLAKE_ADMIN=go bun scripts/supervisor-parity.ts wire    # one category
```

`--capture` regenerates the Go evidence and needs both selectors set to `go`. The script header explains how traces are normalised.

The blackbox suite selects the supervisor and admin independently. `bun run test` runs Bun/Bun, and `bun run test:go-pairings` runs Go/Go, Go/Bun and Bun/Go. To run a single pairing, set the selectors yourself, for example `BOTLAKE_SUPERVISOR=go BOTLAKE_ADMIN=bun bun run test`.

`bun scripts/admin-benchmark.ts > "$TMPDIR/admin-benchmark.json"` times `botlake status` from both executables against one Go supervisor and checks that both print the same bytes.

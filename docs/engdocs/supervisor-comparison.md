# Compare the Go and Bun supervisors

Both supervisors speak protocol version 1 and can be queried with `bl`. Use each supervisor’s own admin CLI to manage it. The Bun admin also works against the Go supervisor for shared commands such as `status`, but the Bun supervisor rejects the Go admin’s explicit `"payload": null` on commands such as `status` and `stop`. Give each its own `BL_HOME` and its own copy of the lake: one database cannot be live under two supervisors. Never point either at `~/.botlake` or at a lake the host supervisor is serving.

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
export out=$PWD/out cmp=$(mktemp -d /tmp/cmp.XXXXXX)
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

The Bun supervisor logs JSON lines on stderr and keeps the three most recent crash logs in `$BL_HOME/lake-crashes/`. Go deletes a crashed lake's log. The [supervisor design](prd/bun-daemon.md#differences-from-the-go-supervisor) lists the intended differences.

Stop each with its own admin, then wait for both `start` processes to exit. The stop reply acknowledges the request before teardown completes:

```sh
BL_HOME="$cmp/go-home" "$out/botlake-go" stop
BL_HOME="$cmp/bun-home" "$out/botlake" stop
```

After both supervisors have exited, remove the disposable directory with `rm -r "$cmp"`.

## Read `botlake inspect`

`botlake inspect` is a read-only snapshot of a running Bun supervisor. Run `botlake inspect --help` for help; it is not listed at the top level. The Go supervisor and admin do not implement it.

| Field | Shows |
| --- | --- |
| `runtime`, `runtimeVersion`, `botlakeVersion`, `supervisorBuildId`, `addonPath`, `pid`, `uptimeMs` | Which build is running and where its addon was extracted |
| `members[]` | Per lake: `state`, `generation`, `pid` (null once reaped), `recoveries`, `lastExit` and up to 16 `transitions` |
| `invocations` | `inFlight` total; a sample with `ageMs`, `phase`, `streaming` and `blockedOnReader` per call |
| `listener`, `upstream` | Open connections and handlers; lake exchanges `open` against `limit` (1,024) and `refused`; `bufferedBytes` queued in userspace |
| `custody` | `activeProcesses`, `faultedWorkspaces` and a sample of each |
| `logging` | `droppedLines`, `lastWriteError`, `bufferedBytes` for stderr |
| `tracing`, `native` | Export queue drops and failed HTTP attempts; caught addon panics and detached cleanup faults |
| `memory` | `rss`, `heapUsed`, `external`, `arrayBuffers` in bytes; they overlap, so do not add them |

Samples hold at most 64 entries. Members, invocations and custody processes report an omitted count, and faulted workspaces a total, so truncation is visible.

## Automated comparisons

Run `bun run test:compat` to verify the Bun supervisor against released `bl` and Core, not against Go. It uses disposable lakes to check invocation, streams and drain, lifecycle and recovery, custody, and lake-to-supervisor requests. See [development verification](development.md#verify) for prerequisites.

For manual investigation with the blackbox tests, select a supervisor and admin independently: `BOTLAKE_SUPERVISOR=go BOTLAKE_ADMIN=bun bun run test`. Both default to Bun. The selectors are for diagnosis, not a required mixed-pairing pass.

`bun scripts/admin-benchmark.ts > /tmp/admin-benchmark.json` times `botlake status` from both executables against one Go supervisor and checks that both print the same bytes in that benchmark. It exits nonzero after writing results if Bun p50 exceeds 15 ms. This benchmark does not enforce the wire contract or reproduce the broader [startup measurements](LIMITS.md#measurements).

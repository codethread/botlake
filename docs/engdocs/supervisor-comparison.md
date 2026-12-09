# Compare the Go and Bun supervisors

This guide lasts until the Go reference is removed. Both supervisors speak protocol version 1, and either admin CLI can run shared commands against either supervisor. The [supervisor decision](adr/0005-bun-supervisor.md) holds the reasons and measured costs.

Give each supervisor its own `BL_HOME` and its own copy of the lake: one database cannot be live under two supervisors. Never use `~/.botlake` or a lake the host supervisor is serving.

## Run them side by side

After [checkout setup](../../README.md#development-setup), `out/` holds `botlake` (Bun), `botlake-go` (the Go reference) and `bl`. `bun run build:cli` rebuilds all three.

1. Prepare a stopped lake and copy it once per supervisor. Keep the directory path short, because Unix socket paths have a length limit.

   ```sh
   export out=$PWD/out cmp=$(mktemp -d /tmp/cmp.XXXXXX)
   echo "$cmp" # export out and cmp again in each new terminal
   mkdir -p "$cmp/go-home" "$cmp/bun-home" "$cmp/ws"
   "$out/botlake" init --workspace "$cmp/ws" --name cmp
   cp -R "$cmp/ws" "$cmp/ws-go"
   cp -R "$cmp/ws" "$cmp/ws-bun"
   ```

2. Start each supervisor in its own terminal and wait for `{"ready":true}`:

   ```sh
   BL_HOME="$cmp/go-home" "$out/botlake-go" start
   BL_HOME="$cmp/bun-home" "$out/botlake" start
   ```

3. Start each copy and compare answers. Always pass `--workspace` with the copy's path, because a name or Git discovery can select another lake.

   ```sh
   BL_HOME="$cmp/go-home" "$out/botlake-go" lake start --workspace "$cmp/ws-go"
   BL_HOME="$cmp/bun-home" "$out/botlake" lake start --workspace "$cmp/ws-bun"
   BL_HOME="$cmp/go-home" "$out/bl" --workspace "$cmp/ws-go" node list > "$cmp/go.json" &&
     BL_HOME="$cmp/bun-home" "$out/bl" --workspace "$cmp/ws-bun" node list > "$cmp/bun.json" &&
     diff "$cmp/go.json" "$cmp/bun.json"
   ```

4. Stop both, wait for both `start` processes to exit, then delete the directory:

   ```sh
   BL_HOME="$cmp/go-home" "$out/botlake-go" stop
   BL_HOME="$cmp/bun-home" "$out/botlake" stop
   ```

To run the blackbox suite against a chosen pairing, set `BOTLAKE_SUPERVISOR` and `BOTLAKE_ADMIN` to `go` or `bun` (the default). `bun scripts/admin-benchmark.ts` times `botlake status` from both executables against one Go supervisor.

## Intended differences

| Area | Go | Bun |
| --- | --- | --- |
| Forwarded values | Re-encoded; integers beyond 2^53 are rounded | Sent as received |
| Strict JSON | Member names match in any case; a repeat keeps the last value | Names match exactly; repeats and malformed UTF-8 are refused |
| Partial request line at the deadline | Dispatched | Closed without dispatch |
| Caller disconnects from a quiet call | Noticed late | The call is aborted promptly |
| Runner hangs after `stopped` | Waits without limit | Killed and reaped after two seconds |
| Crashed lake logs | Deleted | Last three kept; every unintentional exit is logged |
| Exit during startup | A buffered ready can still publish the lake | The start fails |
| `lake start --install` | Blocks other lifecycle work; output is unbounded | Locks only its workspace; keeps up to 1 MiB of output |
| Install whose exit cannot be confirmed | The workspace can start again | Further starts there are refused for the supervisor's lifetime |
| Start during shutdown | Races the exit | Refused with `supervisor is stopping` |
| Second termination signal | Ignored until shutdown ends | Exits 1 |
| Lost instance lock | Keeps serving | Reports live custody and exits |
| Closed stderr reader | Can kill the supervisor | Lines are dropped and counted |
| Lost custody wait status | Escalation continues | No further signals; the stop is reported as uncertain |
| Custody panic | The supervisor exits | That workspace refuses launches; `status` adds `custodyFaults` |
| Process environment | Missing and empty variables compare equal on relaunch | They differ |
| Process stdin | A pipe | A private read-only file, or `/dev/null` when empty |
| Invalid `BL_ERROR_FORMAT` | Uses the default | The command is refused |
| `BUN_FEATURE_FLAG_NO_ORPHANS` | Ignored | `start` refuses while it is defined |
| Completions | `botlake completions zsh` covers both commands | `botlake --completions SHELL`, and `bl --completions zsh` |
| Inspection | None | `botlake inspect` |

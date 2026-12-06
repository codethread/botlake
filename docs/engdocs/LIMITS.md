# Runtime limits

- Only the current database generation is supported; no data migrations or compatibility layer. Each lake stores nodes in `.botlake/world.db`.
- `botlake init` creates empty JSON configuration without installing or selecting extensions. Names come from configuration or the workspace basename. Durable auto-start registration and automatic temporary-database management are not implemented.
- Operation deadlines signal cancellation cooperatively. Evaluation runs in a separate caller-side process with an enforced overall deadline; it is trusted code, not a sandbox. Completed mutations are not rolled back if a script fails.
- Wakes and crash-recovered Cron actions are at least once. Deduplicate external effects using occurrence IDs.
- Process custody lasts for the supervisor lifetime. Lake restart, including a failed replacement and later retry, adopts retained processes; supervisor replacement does not. Orderly supervisor shutdown sends `SIGTERM` to each custody process group, then `SIGKILL` to any group still alive two seconds later. A fatal supervisor exit leaves custody processes running and logs each one.
- Managed agent launches are headless. Declared executable bins retain caller terminal I/O. Interactive agent launch, a work dashboard and cross-lake identity replication are not implemented. Work and authored Workflow are optional extensions; automatic dispatch and notification delivery are not supplied.

## Supervisor

The Bun supervisor accepts these limits. Those marked "as in Go" are inherited unchanged.

- A runner that cannot be reaped after `SIGKILL` is waited on without limit. If a lifecycle operation such as stop or restart is waiting for that exit, it holds the lifecycle lock until the reap, and every later lifecycle operation waits behind it. No replacement is published on an assumed exit. A second termination signal still exits the supervisor.
- Custody calls and owned jobs share four native worker threads across all workspaces. A launch stalled on a hung filesystem while it holds its ledger lock can starve custody calls in other workspaces and pin a lake start.
- A relay blocked on a client that stopped reading keeps its upstream slot after its lake has gone. With 1,024 such clients the supervisor refuses calls to healthy lakes. `botlake inspect` shows these calls as `blockedOnReader`.
- After a runner exits, the supervisor waits up to one second for replies the runner wrote before exiting. If a descendant still holds the reply descriptor, a call arriving in that second is admitted and answered `delivery uncertain` rather than refused. Go gives the same answer.
- State grows with each distinct workspace path ever started (a runtime entry, the last failed snapshot and an empty custody ledger) and with acknowledged owner and key tombstones, as in Go. If the crash archive under `BL_HOME/lake-crashes/` cannot be written, each crash leaves its run directory behind.
- If a fatal exit lands during an orderly stop, its report can list a custody process as left running that the stop then terminates.
- A lake that answers with a non-200 status and never ends the body is waited on without limit until 4 MiB of it has arrived, as in Go.
- Renaming a workspace directory strands its custody processes, as in Go. Calls resolve the new canonical path, which has no custody; the old processes stay unreachable until supervisor shutdown terminates them.
- A ready runner that sends an unsolicited `stopped` or `failed` gets two seconds to exit before it is killed. Its exit is then handled as unintentional and recovered.

## Agents

Catalog aliases support documented seats, inheritance, flag expressions and ordered fallbacks. Accepted runs freeze their resolved settings. Caller-sensitive allow/deny visibility, live alias registration and arbitrary overlays are not implemented.

`agent catalog` inspects seats; `agent list` returns paged run summaries, and `agent show ID` summarizes one run with explicit expansions for text, settings and launch details. All managed seats, including `tui`, remain headless. Provider defaults do not bypass approval prompts. Install native identity adapters explicitly; native identity is distinct from process custody and task completion.

Provider tests use deterministic subprocess fixtures, not live model accounts. Configured model names do not establish installed CLI/model availability. Optional native events remain unknown when unavailable; GUI coverage requires a host that actually runs the adapters.

`bun scripts/native-smoke.ts both /tmp/native-smoke.json` probes authenticated Pi and Codex against Luna: managed start/resume, direct native registration, identity context and lifecycle metadata. Use `pi` or `codex` to select one; `BL_SMOKE_PI_MODEL` and `BL_SMOKE_CODEX_MODEL` override models. It copies existing native credentials into disposable homes, uses packed plugins and a disposable database, and removes them on exit. It never installs plugins globally or restarts the live runtime.

## Measurements

The [pool contract](lake-pools.md) compares the current [standalone baseline](standalone-benchmark.json) with the [historical shared-process probe](pool-benchmark.json). These are local measurements, not performance guarantees. Reproduce the standalone result with `bun scripts/benchmark.ts 24` using packed packages, disposable lakes and real SQLite load. RSS counts only the lake processes, not the supervisor or load clients.

The Bun supervisor does **not** meet the twice-Go target for raw relay tail latency. On macOS arm64, two reversed-order pairs at eight concurrent socket-to-runner calls measured Bun/Go p99 of 2.75/1.14 and 3.00/0.94 ms for successful calls; for ordinary runner rejections, 2.91/0.77 and 2.75/0.80 ms. Rejection means in those pairs were 0.62/0.35 and 0.61/0.36 ms. A separate 120-second rejection run averaged 0.66/0.38 ms. These are complete raw round trips, not timings of a `bl` process. A foreign busy runner was present throughout; repeat on the clean candidate before the release decision.

Supervisor memory is higher than Go's. In one macOS arm64 run with one lake, resident memory was 43 MiB at start against 12 MiB for Go, and 190 MiB after a minute of sustained relaying against 24 MiB. It stayed at 190 MiB after 30 s idle while the JavaScript heap fell back to 9 MiB: the heap is not growing, and retention by the allocator is the likely, unproven, cause. `--smol` did not lower it. Hour-long soaks held steady resident memory between 85 and 97 MiB. No memory ratio to Go has been agreed.

Warm `botlake status` against a running Go supervisor took a median 9.1 ms from the Bun executable against 4.6 ms from Go (`bun scripts/admin-benchmark.ts`, 50 samples each), close to twice Go.

The supervisor keeps a fresh, cancellable HTTP exchange per invocation and logs the runner's pre-reply rejection; Go returns that error without the warning. Switching to Bun `fetch` is not an equivalent optimization: its process-wide pending queue can starve a sibling lake. Do not trade isolation, backpressure or diagnostics for this benchmark.

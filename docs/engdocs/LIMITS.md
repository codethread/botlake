# Runtime limits

- Only the current database generation is supported; no data migrations or compatibility layer. Each lake stores nodes in `.botlake/world.db`.
- `botlake init` creates empty JSON configuration without installing or selecting extensions. Names come from configuration or the workspace basename. Durable auto-start registration and automatic temporary-database management are not implemented.
- Operation deadlines signal cancellation cooperatively. Evaluation runs in a separate caller-side process with an enforced overall deadline; it is trusted code, not a sandbox. Completed mutations are not rolled back if a script fails.
- Wakes and crash-recovered Cron actions are at least once. Deduplicate external effects using occurrence IDs.
- Process custody lasts for the supervisor lifetime. Lake restart, including a failed replacement and later retry, adopts retained processes; supervisor replacement does not. Orderly supervisor shutdown first sends `SIGTERM` to each Go-owned native process group, then explicitly force-kills only groups still alive after the cleanup budget expires.
- Managed agent launches are headless. Declared executable bins retain caller terminal I/O. Interactive agent launch, a work dashboard and cross-lake identity replication are not implemented. Work and authored Workflow are optional extensions; automatic dispatch and notification delivery are not supplied.

## Agents

Catalog aliases support documented seats, inheritance, flag expressions and ordered fallbacks. Accepted runs freeze their resolved settings. Caller-sensitive allow/deny visibility, live alias registration and arbitrary overlays are not implemented.

`agent catalog` inspects seats; `agent list` returns paged run summaries, and `agent show ID` summarizes one run with explicit expansions for text, settings and launch details. All managed seats, including `tui`, remain headless. Provider defaults do not bypass approval prompts. Install native identity adapters explicitly; native identity is distinct from process custody and task completion.

Provider tests use deterministic subprocess fixtures, not live model accounts. Configured model names do not establish installed CLI/model availability. Optional native events remain unknown when unavailable; GUI coverage requires a host that actually runs the adapters.

`bun scripts/native-smoke.ts both /tmp/native-smoke.json` probes authenticated Pi and Codex against Luna: managed start/resume, direct native registration, identity context and lifecycle metadata. Use `pi` or `codex` to select one; `BL_SMOKE_PI_MODEL` and `BL_SMOKE_CODEX_MODEL` override models. It copies existing native credentials into disposable homes, uses packed plugins and a disposable database, and removes them on exit. It never installs plugins globally or restarts the live runtime.

## Measurements

The [pool contract](lake-pools.md) compares the current [standalone baseline](standalone-benchmark.json) with the [historical shared-process probe](pool-benchmark.json). These are local measurements, not performance guarantees. Reproduce the standalone result with `bun scripts/benchmark.ts 24` using packed packages, disposable lakes and real SQLite load. RSS excludes the Go supervisor and load clients.

The Bun supervisor does **not** meet the twice-Go target for raw relay tail latency. On macOS arm64, two reversed-order pairs at eight concurrent socket-to-runner calls measured Bun/Go p99 of 2.75/1.14 and 3.00/0.94 ms for successful calls; for ordinary runner rejections, 2.91/0.77 and 2.75/0.80 ms. Rejection means in those pairs were 0.62/0.35 and 0.61/0.36 ms. A separate 120-second rejection run averaged 0.66/0.38 ms. These are complete raw round trips, not timings of a `bl` process. A foreign busy runner was present throughout; repeat on the clean candidate before the release decision.

The supervisor keeps a fresh, cancellable HTTP exchange per invocation and logs the runner's pre-reply rejection; Go returns that error without the warning. Switching to Bun `fetch` is not an equivalent optimization: its process-wide pending queue can starve a sibling lake. Do not trade isolation, backpressure or diagnostics for this benchmark.

# Bun supervisor design

The `botlake` executable is a Bun implementation built on Effect and XState, with Rust crates for logic it shares with the `bl` client and for process custody. It replaces the Go supervisor. Both wire protocols stay at version 1 in meaning, so the released `bl` and every lake's own `runner.ts` work unchanged. `out/botlake` is the Bun build; the Go reference still builds as `out/botlake-go` for comparison by hand until a release retires it. No release ships the Bun supervisor yet.

Design rules:

- The [wire contract](#wire-contract) is what released peers can observe. The supervisor does not imitate Go's bytes, error prose or path quirks.
- Effect's own modules are used as documented wherever they fit. What stays hand-written is [listed with its reason](#hand-written-on-purpose).
- Logic that `bl` and `botlake` both need has one definition, in a Rust crate.
- Most behaviour is covered by fast unit tests over pure code and in-memory ports.
- A supervisor that holds connections and processes for days fails loudly and can be inspected while running.

Out of scope: lake pools, a custody broker that outlives the supervisor, and any change to `runner.ts`, the lake wire protocol or `cli/bl`. The first two have [seams](#seams-kept-for-later).

The first implementation was a byte-for-byte port of Go. The [Effect-native rework](#effect-native-rework) replaces Go parity with released-peer compatibility and lists the remaining qualification and release decisions.

## Evidence behind the design

Throwaway spikes on macOS arm64 with Bun 1.4.2 decided the main choices.

| Finding | Decision |
| --- | --- |
| Bun reaps a child before JavaScript sees the exit, so the Go guarantee that an unreaped group leader pins its PGID cannot be rebuilt in JavaScript. Children spawned natively stayed waitable. | Custody is native. |
| `Bun.listen` closes the connection on a client half-close and lost a delayed reply. `node:net` with `allowHalfOpen` did not. | The listener uses `node:net`. |
| `fetch` over a Unix socket held `events` and `await` open through 310 s of silence, but Bun queues requests beyond 256 simultaneous fetches silently. | The transport was chosen by a saturation probe; a slow contract keeps proving quiet streams survive. |
| Parsing and re-encoding a frame rounded `9007199254740993` and rewrote item bytes. With `JSON.parse` and `JSON.stringify`, `1.0` became `1` and `1e400` became `null`. | Forwarded values are spans of the original bytes. |
| On a 16.7 MiB frame the span scanner took 29.5 ms, `JSON.parse` 26.9 ms, and parsing then re-encoding 40.5 ms. | The scanner is kept for fidelity, not speed. |
| Effect's `SocketServer` on a Unix path reached `listen` synchronously, answered after a client half-close and honoured backpressure. Closing its scope while a client had stopped reading never returned. | The listener uses `effect/socket` only if it meets the listener contract without a workaround. |
| A traced `Effect.fn` call cost about 0.7 µs against 0.1 µs untraced. | Spans go on operations, never on frames. |
| `bun:ffi` is documented as experimental. An N-API addon loaded from source and from a compiled executable on arm64 and x64. | The bridge is a narrow N-API addon. |
| Compiled with bytecode, warm `botlake status` took about 8 ms against 6 ms for Go; from source with Effect imported eagerly it took about 64 ms. | Ship a compiled executable and keep admin commands off the supervisor's import graph. |
| `process.execve` preserved PID, terminal and exit status. | `bin run` needs no native helper. |
| The relay spike matched Go at concurrency 1, 8 and 32. | No Rust relay. The implemented relay misses the raw tail target and uses more memory than Go; see [measurements](../LIMITS.md#measurements). |

The scanner timing, socket server and tracing rows were measured on Bun 1.4.4 with Effect 4.2.0 on a loaded host. The tasks that depend on them repeat the checks on the pinned Bun.

## Shape

```text
bl (Rust) ----+
              +--> botlake.sock --> application (Effect) --> domain (pure)
botlake admin +                         |
(Bun, lazy)                             +--> ports --> Bun adapters --> bun runner.ts (one per lake)
                                              |
                                              +--> N-API addon --> Rust crates (context, custody)
```

| Layer | Contents | Rule |
| --- | --- | --- |
| Domain | Wire schemas and codecs for both protocols, the member lifecycle machine, the relay translator, the member registry | No I/O, timers or imports from adapters. |
| Ports | One `Context.Service` each: `Listener`, `LakeHost`, `LakeTransport`, `Lease`, `Custody`, `Jobs`, `WorkspacePaths`, `SupervisorEnv` | Each states who owns and who releases its resources. |
| Application | Layers for operation dispatch, the lifecycle lock, crash recovery, shutdown, inspection | Effect is the only runtime: scopes, deadlines, cancellation, logging and tracing. |
| Adapters | The live Layer of each port: listener, `node:http` relay, lake child spawn, addon bindings, filesystem | Runtime and unstable platform APIs do not leak past this layer. |
| Entrypoints | `start` (the composition root), admin commands | Admin commands import the supervisor only for `start`. Environment variables are read here, through `effect/Config`. |

Tests provide an in-memory Layer for each port.

Two rules keep Layers from weakening the failure design:

- Custody and lake teardown are never Layer finalizers. Only the shutdown owner calls them, so a fatal exit leaves custody trees alone.
- A Layer's scope does not supervise a fiber. Essential fibers are joined or routed to the fatal path.

Oxlint overrides in `.oxlintrc.json` enforce these import rules for `cli/botlake/src`.

The supervisor never imports `@botlake/core`. Each lake installs its own Core, so the supervisor carries its own definition of lake wire version 1.

### Source layout

```text
cli/
  Cargo.toml            workspace
  bl/                   client
  crates/context/       Git and workspace discovery, used by bl and the addon
  crates/custody/       process custody, pure Rust: platform layer, then ledger
  crates/node/          N-API binding: context, custody, owned jobs, flock
  botlake/              Bun package with its own lockfile
    src/{domain,ports,application,adapters,entrypoints}/
    test/               unit tests, fakes, contract/ and protocol vectors/
  cmd/, internal/       Go reference, removed with the release that retires it
```

`cli/botlake` stays outside the root workspace globs so a release build needs neither the root install nor npm resolution for extensions.

## Decisions

### Lake lifecycle

One pure XState machine per member models spawning, awaiting prepared, activating, awaiting ready, ready, draining for stop or restart, stopped, failed and recovering. Tests use `initialTransition` and `transition`; no actor runs in production. The machine alone chooses the next command. A single Effect interpreter executes commands and feeds results back, so the handshake order is written once and deadlines have one owner.

A transition and the registry change it implies happen without yielding. Asynchronous results carry the member's generation and are dropped if it has moved on.

Invocations are not machine events: a profile showed the per-call transitions costing more than the relay they guarded. The machine still owns the door through two tags. `published` marks the states visible to routing; `admitting` marks the one that admits, `ready`. The interpreter reads the snapshot at admission: for the resolved generation, `admitting` admits, and a state that is `published` but not `admitting` (draining, awaiting the stop exit, forcing the stop) refuses with the drain's reason. It registers the call's relay in the generation's relay map in the same synchronous step, so a drain always reaches every admitted call, and the `closeAdmission` command tells exactly those relays before the drain line is written. The relay map and the invocation inspection are the only record of in-flight calls; releasing the generation drops the map. Only the lifecycle events remain transitions.

Go behaviour that the port keeps:

- One 15 s budget covers prepared and ready. A stop gets 10 s for the stopped reply.
- Admission closes before the drain message is written. An admitted unary call may still finish inside the runner's 5 s budget.
- Only a published member is visible to `status`, `lake list`, `lake status`, name resolution and the name-collision check: one that is `ready`, or draining until its process exits. Go keeps a draining member routable, which is how a request that meets the drain gets `not-admitted` rather than `unknown workspace`. Only `ready` admits. Every other state appears only in `inspect`.
- A name collision is detected between prepared and activate.
- An unintentional exit removes the member and starts one replacement with the environment captured at start. A replacement that fails is not retried. An interrupted invocation is never replayed.
- `restart-host` stops every lake before restoring any, and `host-status` and the placeholder host fields in `status` keep their shapes.

The request router and the member registry are a dispatch table and a keyed collection. They are not state machines.

### Wire contract

Protocol version 1 is defined by what a released peer can observe:

| Contract | Not contract |
| --- | --- |
| Member names, the JSON value of every member, and whether a member is present | Key order, escaping and whitespace |
| Limits: 4 MiB for a request line, 1 MiB for a lake reply, 16 MiB for an invocation frame | The wording of decoder, file and lookup errors |
| Ordering: an opener before items, at most one terminal frame | How a value is printed inside a message |
| An error's `type`, `code` and `details`, and the `delivery` values |  |
| A forwarded value is the JSON value its sender wrote, number tokens included |  |

Messages the supervisor writes itself, such as `unknown workspace` and `workspace is not running`, stay stable because people and tests read them.

Decoding has one path. A hand-written scanner validates that the bytes are exactly one JSON value and locates the top-level members without decoding numbers. Each member becomes a decoded scalar or a span of the original bytes, and an Effect `Schema.Struct` checks the result with excess members refused. Member names match exactly, a repeated member is refused and invalid UTF-8 is refused: an ambiguous message fails loudly. A member may be `null` only where a released peer sends `null`.

- The released Go `botlake` admin sends `"payload": null` when a request has no options. For every operation except `invoke`, the supervisor reads that payload as absent. Omitted lifecycle options carry no environment override. `invoke` still refuses an explicit null payload with `invoke payload must be an object`.

Frames the supervisor builds are `JSON.stringify` of schema-encoded values. A frame that carries a forwarded value is spliced around the original bytes.

The compatibility suite runs the wire-facing blackbox cases against the supervisor under test, with `bl` built from `v0.3.4` and lakes on Core `0.7.5`, the npm release current at that tag. It also checks the Go admin built from `v0.3.5` against the Bun supervisor.

### Relay

The transport is a port, and the adapter is `node:http` with `socketPath` and no agent. A saturation probe (`cli/botlake/test/contract/transport/saturation-probe.ts`) held 300 quiet exchanges against one lake, then invoked another, on Bun 1.4.2 from source and compiled. `fetch` delivered 256 and queued the rest silently, including the other lake's call; setting `BUN_CONFIG_MAX_HTTP_REQUESTS` inside the process had no effect, so raising it would need the variable at process start. `node:http` delivered 3,000 with the other lake answering in milliseconds and has no runtime queue to strip from children. The transport gets no idle timeout. The supervisor counts open upstream exchanges, refuses loudly at its own limit of 1,024 before anything is sent, and reports the count in `inspect`.

Requests use no keep-alive, timeout or redirects. The invocation's scope owns the HTTP request from before response headers and destroys it on exit.

A bounded byte framer splits NDJSON at 16 MiB per frame; a line ends at LF and loses one trailing CR. Effect's `Ndjson` is not used here because it parses each line and ends a line at a bare CR. The [scanner](#wire-contract) reads the short members and forwards `value` and `error` as the original bytes. The relay pulls a bounded amount per connection, so a stalled reader cannot grow a queue. The reply body is an Effect `Stream` from the Bun platform's `NodeStream.fromReadable`, with one Node read per pull. A premature close fails after the bytes already received.

The same scanner builds the outgoing payload. It reads the caller's `workspace` override, removes every occurrence of `workspace`, `request_id`, `generation` and `invocation_id`, including escaped spellings, and writes each once.

The translator is a pure function from lake frames and drain state to client frames. It preserves:

- at most one terminal frame, and the opener before it;
- `not-admitted` for a request refused at the door and `uncertain` for one interrupted after admission;
- no fabricated terminal when the lake disappears without a drain.

### Listener

The `Listener` port is narrow: serve a handler, and for each connection give the request line, an effect that completes at read end-of-file, a backpressured write and the buffered byte count. Interrupting the handler is how a connection ends early.

The server adapter stays on `node:net` with `allowHalfOpen`: the platform socket server waits for queued writes when interrupting a handler, which can block shutdown indefinitely, and its writer can report short writes successful before an asynchronous failure. The admin client uses `effect/socket` over the Bun socket adapter and retains the writer until the response ends so it does not send a FIN after the request. At the deadline the client aborts with a close event because scope release is a graceful close.

Each connection gets an absolute 10 s deadline and a 4 MiB cap for its request line, then no deadline. Writes honour backpressure. The supervisor tracks accepted connections and ends stragglers explicitly at shutdown, because closing the listener leaves them open.

LF or peer EOF can complete a line. The initial deadline discards any partial line without dispatch; expiry is not peer EOF.

A read end-of-file counts as a caller disconnect for `invoke` and `lake-install-start` only. Unlike Go, the Bun relay notices that disconnect even before upstream headers arrive, and an install-and-start request can stop waiting for admission. A write error is a disconnect for every operation. A disconnect abandons the reply, never an admitted custody reservation or its cleanup.

The socket is bound under a `0177` umask, restored before the ready line, so there is no window where the socket is world-accessible. A final frame still being flushed to a slow reader arrives whole; at shutdown a connection whose reader has stopped is destroyed, not waited for.

No stream has an idle timeout. A lake restart ends the streams that lake was serving with a typed terminal; connections to other lakes and custody are untouched.

### Lake host

`SupervisorEnv` owns the environment for future runner and custody launches. `env-add` and `env-remove` replace that snapshot, not the caller environment captured for a lake or install.

`LakeHost` starts a member and hands back its control channel, reply channel and exit. The standalone adapter spawns `bun runner.ts` with the control pipe on stdin, replies on descriptor 3 and the locked database lease on descriptor 4, resolving `bun` through the supervisor's current `PATH`. Replies are a pulled `Stream` of decoded lines over a paused `node:net` socket. The adapter reads the remaining buffered bytes before reporting a socket error; `NodeSocket.fromDuplex` reports the error immediately and can drop bytes already buffered. The supervisor holds at most one read and a partial frame outside the socket, so a slow observer backpressures the runner. A reply-channel error while the member is ready is logged once with the member, generation and error. After reaping, the observer and the member use the same one-second window to inspect replies before recording the exit. If no terminal reply or EOF can be read in that window, the observer retains the log rather than assuming a clean stop.

`WorkspacePaths` resolves a workspace to its canonical path with Effect's `FileSystem` and `Path`. Path resolution, command lookup, run-directory setup, the lease probe and the instance-lock check run off the JavaScript thread, so relays, timers and fatal exit keep running even if a lifecycle request or the orderly drain must wait. The runner's synchronous `Bun.spawn` still has a [filesystem stall window](../LIMITS.md#supervisor). Socket bind, unlink on listener close, and pre-ready stale socket removal remain synchronous; unlink runs directly after the off-thread ownership check, without posting another filesystem task. Command lookup has one rule, shared with custody: the first `PATH` entry holding an executable regular file wins, and a match through a relative entry is refused.

Two bounds the runner's exit and logs need:

- After `stopped`, end-of-file or `failed`, Go waits for the process to exit with no bound. A runner that hangs there pins the lease and blocks all later lifecycle work. The standalone adapter grants two seconds for exit, then kills and reaps. Its exit record includes the phase, generation and whether a fresh descriptor could acquire the lease after reap. No replacement is published on an assumed exit.
- Go deletes a lake's run directory, and with it `runtime.log`, when the process exits. The standalone adapter keeps the three most recent crash logs under `<home>/lake-crashes/` and logs every unintentional exit with generation, status and uptime.

`lake start --install` runs the install under a per-workspace lock (a reference-counted `RcMap` of semaphores) outside the global lifecycle lock, then rechecks membership. In Go a two-minute install blocks crash recovery of every other lake. Capture stdout and stderr together and drain the capture pipe as an Effect `Stream`. Keep the Bun reader so cutting off a lingering writer still collects a read that has already completed. Keep at most 1 MiB of diagnostic bytes and mark any elision; continue draining so output volume alone does not change the exit verdict. After the leader exits, wait up to two seconds for EOF, as Go does. If the native wait fails after spawning and cannot confirm exit, the workspace cannot be started again in this supervisor: the install may still be modifying it. Other workspaces remain available.

### Custody

The whole custody service is ported from Go to a Rust crate: reservations, records, tombstones, launch, the cancel and reap fence, TERM then KILL escalation, and group scanning. Go holds all of that under one mutex, and splitting it across a language boundary would mean inventing a protocol between the halves.

The crate has two layers. The platform layer owns spawn, observation, signals, group scans and reaping. The ledger sits on a platform trait, so it is tested against a fake and against recorded traces, compared as JSON values.

- The crate spawns with `posix_spawn` and `POSIX_SPAWN_SETPGROUP`, and observes exit without reaping. If the leader exits before any cancel, its exit is claimed and reaped at once and a later cancel waits for that fact instead of signalling; if cancel wins, the unreaped leader anchors the PGID until the last group signal and scan. A PGID is never scanned or signalled after its anchor is released.
- Children start clean: default signal dispositions, an empty signal mask and no inherited descriptors beyond those intended. Bun ignores `SIGPIPE`, and a raw `posix_spawn` would pass that on. A leaked lease descriptor in a long-lived child would block that lake from restarting. Every descriptor the addon opens is close-on-exec.
- Its API is message-shaped and takes the `process.*` payload bytes as they arrive. Rust decodes them strictly and returns the result. TypeScript relays and holds no process state or second schema.
- No call blocks the JavaScript thread, and no thread or task slot is held per live child. One native observer serves all children. Cancel and shutdown complete asynchronously. The ledger module documentation (`cli/crates/custody/src/ledger/mod.rs`) states which calls answer at once and which complete later.
- Panics are contained at entrypoints and in native threads, and the addon is always built with unwinding. A poisoned ledger faults that workspace's custody: launches are refused loudly and `status` and `inspect` say so.
- The supervisor passes its environment explicitly on each launch, because `env add` and `env remove` change JavaScript's view and may not change the C environment. A bare command name resolves against that environment's `PATH` by the [lookup rule](#lake-host). If the effective-access probe is refused or unavailable (`EPERM` or `ENOSYS`), a regular file with any execute bit counts as a match; the spawn still enforces access.
- Exit facts keep their wire shape, including the signal names lakes already receive, from per-platform tables. Messages do not imitate Go's quoting or errno text.
- Launch idempotence compares specifications structurally and keys reservations by the owner and key pair. Go's comparison conflates a missing variable with an empty one.

The Linux backend needs glibc 2.34+ (`posix_spawn_file_actions_addclosefrom_np`), Linux 5.4+ (`waitid(P_PIDFD)`) and a visible `/proc` process table. Run the real-process contracts with `cargo test --manifest-path cli/Cargo.toml -p botlake-custody` and the interpreted/compiled wait proof with `bun cli/crates/custody/proof/run.ts`. In a container use a reaping init and a non-root user.

Wait ownership is a precondition, not something to detect afterwards. Nothing else in the process may reap custody's children. Launch Bun in its default mode with `BUN_FEATURE_FLAG_NO_ORPHANS` unset; the opt-in Linux watchdog has a wait-any path and is not supported for in-process custody. `botlake start` refuses to run while that variable is defined, whatever its value, before it takes the instance lock. The wait proof shows it under Bun child churn and has passed on macOS arm64 and Linux arm64. Custody does not ship in-process on a platform where it has not passed. At runtime a lost wait status fences that handle from further signals and reports the stop as uncertain; it cannot make an earlier signal safe.

Custody lasts for the supervisor's lifetime and survives lake restarts. Before the first spawn for a canonical workspace path, the supervisor opens one `Custody` handle under `BL_HOME/processes/<sha256 of path>` and retains it even if the spawn fails or the lake stops. `status.activeProcesses` includes nonempty ledgers whether or not the lake is published. Only orderly supervisor shutdown calls the handle’s `shutdown`. On a fatal exit, refuse new workspace opens and seal each ledger against launches under the same lock as its live-handle report. This leaves existing processes alone without letting a queued launch create an unreported child after the census. Dropping a reply (including teardown of its JS Worker) neither revokes the request nor releases its wait ownership. Losing the last JS handle does not kill live children, keep the JS event loop alive, or prevent natural reaping while the process remains alive.

### Owned jobs

`lake eval` and the install step of `lake start --install` each run one child in its own process group in the caller's session, with redirected descriptors and a group kill on deadline, interrupt or disconnect. They use a small native helper built on the custody platform layer, so the kill has the same anchor as custody. They take no reservation. The `Jobs` port borrows the caller's descriptor mappings: the addon duplicates them close-on-exec before returning to JS. Interrupting the Effect requests a group kill and waits for the native result. The result describes the leader's exit and whether the group was signalled, not proof that all descendants were reaped.

### Bridge

An N-API addon built with napi-rs. Calls are coarse: resolve a workspace, take a lock, send a custody request, run an owned job. Nothing crosses the bridge per frame.

| Shared in Rust | Stays in TypeScript |
| --- | --- |
| Git and workspace discovery | Wire codecs and framing |
| Process custody and owned jobs | Lake lifecycle and relay |
| `flock` for the single-instance lock and the database lease | Result and error rendering for admin commands |

Admin commands load the addon only when they need it: for Git discovery when no workspace is given, and for `lake eval`.

Custody requests and jobs use a shared native executor and exit observer. A terminal failure of that shared observer is visible in every instance’s fault state and refuses new launches and jobs; failure to observe one PID is local to that handle. Parked completions hold no worker thread. Only the promise settlement belongs to the calling N-API environment. Run `bun cli/botlake/test/contract/custody/run.ts` for the source and embedded-addon contracts (including teardown); on Linux use a non-root container with a reaping init.

If the addon fails to load, the command says which file it tried and why, and exits non-zero.

### Admin commands

One `botlake` executable. The Effect command tree owns help, flag parsing, usage errors and shell completions. Output and exit status are the supervisor's own interface, verified by blackbox tests. Results are rendered from the original bytes, so large numbers survive. `bin run` replaces the process with `process.execve`. `lake eval` keeps the result on descriptor 3 and the overall deadline. The client has a one second connect limit and a thirty second deadline, extended for an install.

### Failure and inspection

Any supervisor exit is expensive. Lake membership is in memory, so a restarted supervisor comes back empty, and an orderly shutdown terminates every custody tree. Failures are therefore contained in the smallest scope that is still safe.

| Scope | Examples | Response |
| --- | --- | --- |
| One request | Malformed frame, relay protocol violation, write error | The caller gets an error frame, or end-of-file where no terminal frame can be vouched for. The cause is logged. |
| One lake | Bad handshake, failed restart, runner crash | That member fails and follows the recovery policy. Other members continue. |
| One custody handle | Lost wait status, failed signal | That handle is fenced and reported as uncertain. |
| One workspace's custody | Poisoned ledger | Launches there are refused loudly. Existing children are left alone. |
| Supervisor | Lost the instance lock, listener dead, registry corrupt | Refuse new launches, log every live custody handle with owner, key, PID, PGID and output paths, then exit non-zero without terminating custody trees. The report has a two-second budget; if a ledger cannot be read, log which workspace could not be reported. A Go panic leaves them alive in the same way. |

Orderly teardown of custody happens only on `stop` and on the first termination signal. Shutdown has one idempotent owner: acknowledge, refuse new starts and recovery, drain lakes in parallel while `process.*` stays available, then stop custody, end accepted sockets, unlink the socket and release the lock last. A second signal fences further teardown, attempts to log the current state and exits 1 without waiting for shutdown.

Fatal reporting closes admission without invoking orderly shutdown. If custody cannot report within two seconds, log the incomplete report and still exit non-zero.

Expected failures are typed errors. Essential fibers are joined or observed, since a forked fiber that fails does not fail its parent.

Logs are JSON lines on stderr, never on the stream that carries the ready line. Every lifecycle transition, relay anomaly and custody anomaly carries the member, generation, request ID and invocation ID that apply, and the trace and span IDs of the operation that wrote it.

### Tracing

Every effectful function is a named `Effect.fn`, so it has a span and a named stack frame. Admin commands leave local tracing enabled. Code that runs per frame (the relay step, a frame write, the framer) is `Effect.fnUntraced`, and the pure domain is covered by the span of the effect that drives it. Use `effectFnOpportunity` with named-span suggestions to catch recognized `Effect.gen` wrappers. A syntax rule rejects unnamed `Effect.fn` calls, which that diagnostic does not flag.

`supervisor.dispatch` is the request span (`operation`, `request_id`). Its child `invoke.open` covers admission, upstream open and the first reply (`member`, `generation`, `invocation_id`). Both spans end after a successful opener write, before the next stream frame. Later relay log lines carry copies of the opener's `trace_id` and `span_id`, not a reference to either span. Bounded lifecycle operations use `supervisor.startLake`, `supervisor.stopLake`, `hostOperations.restartHost` and `supervisor.shutdown`; `members.request` traces a lifecycle verdict; `members.event` traces each synchronous interpreter step and parents the `members.command` spans it emits. Custody requests and owned jobs use `supervisor.processRequest` and `jobs.run`. Replace both Effect default loggers with the supervisor's JSON logger; retaining the default tracer logger would append each log line as a span event. A span that stays open for days would export nothing until it ended.

Export is off unless `BL_OTLP_ENDPOINT` is set to the full HTTP(S) traces URL (for example `http://localhost:4318/v1/traces`). Only `start` dynamically imports the exporter, and only when export is enabled. The executable still contains the exporter code, but admin commands do not evaluate its modules or initialise the exporter. Build the exporter with an isolated Effect config provider so it cannot read resource attributes or other standard `OTEL_*` variables from the supervisor environment that lakes and custody processes inherit.

Requests do not wait for the collector. Start with 64 spans per batch, 256 pending spans, one export in flight, a one-second export interval and a 250 ms fetch deadline per attempt. Effect retries transient failures in the background and logs when it disables export after repeated failure. Its `onDrop` counts queue overflow only; failed batches, spans discarded while export is disabled, and shutdown discards are not included. Report failed HTTP attempts separately from overflow: count each transport failure or deadline before response headers and each non-2xx status, including retries but not cancellation by shutdown. Keep the last failure category and time, not raw request data or a total span loss count. The exporter ignores response-body read errors; a 2xx status does not establish that the body was read successfully.

On orderly exit, the shutdown owner starts one monotonic two-second deadline after teardown. Give the trace flush at most 200 ms within it while the exporter scope is open, then close that scope with its finalizer timeout set to zero. Stderr gets only the remaining time, with its final diagnostic reserve intact. A completed trace flush does not confirm delivery. Do not wait for export on a fatal exit or second signal.

Stderr writes run off the JavaScript thread, one at a time in FIFO order, without changing flags on the inherited descriptor. Already queued regular-file lines can share a write (up to 64 KiB, or one larger line); pipes keep individual writes. A failed write or a full 1 MiB queue drops the affected source line, not the request. Only exit diagnostics can use an additional 1 MiB of headroom in the same FIFO; a saturated ordinary queue cannot consume that reserve. After a successful write, one warning reports unreported drops; for a file batch it follows the whole batch. A stalled reader cannot block serving. Shutdown attempts the last lines, but never waits indefinitely for a reader: fatal reporting and its flush share two seconds (100 ms reserved for the final diagnostic); an orderly exit allows two seconds after teardown and a second signal allows only the final 100 ms. A pipe that never drains cannot receive an orphan report.

A new read-only operation, `inspect`, with a matching `botlake inspect` command, reports for the running supervisor:

- `logging`: cumulative dropped lines, last stderr write error and buffered source bytes (including the in-flight write);
- `tracing`: whether export is configured, cumulative spans rejected by a full export queue, failed HTTP attempts and the last failure category and time;
- `native`: counts of addon panics, exit-notice recipient panics and detached owned-job reclaim faults (reclaim panic, scheduling, kill, exit check and reap), with the last panic source location, affected leader PIDs and OS errors where available;
- runtime and its version, CLI version, addon path and uptime;
- member state, generation, live PID, recovery count, last exit and up to 16 recent transitions per member;
- in-flight invocations from admission to terminal: age, phase, whether streaming, waiting for upstream data or blocked on client backpressure;
- open connections, upstream exchanges against the limit, userspace bytes queued at the listener, HTTP transport and relay, active custody processes and custody faults, memory.

The snapshot samples at most 64 entries each for members, invocations, active custody processes and faulted workspaces. Invocation samples are retained at admission. Long identifiers are truncated. Inspection does not take the lifecycle lock and holds no environment values, launch specifications or output.

`status` keeps its released shape while custody is healthy. A workspace custody fault adds `custodyFaults`, keyed by canonical workspace path. `inspect` reports affected workspaces but does not include native panic text. Member, invocation and custody samples report totals, so truncation is visible.

Caught addon panics and detached cleanup faults never write to stderr from native code. `inspect` reads process-local counters and one bounded sample per fault kind on demand; no native-to-JavaScript callback or background poll is needed. The addon counts panics before unwinding, including panics counted again at a specific containment site. If a panic races with sampling, the count is retained but the location sample can be missed.

### Shipping

`bun build --compile --bytecode --no-compile-autoload-dotenv --no-compile-autoload-bunfig` produces one `botlake` file with the addon embedded. Compiled executables otherwise load `.env` and `bunfig.toml` from the working directory by default, which would leak a workspace's settings into every lake and managed process. The blackbox fixture uses the same kind of artifact so tests exercise what ships.

The artifact is checked from a clean install under a service-like `PATH`, home and working directory, with no checkout and no global Core. Each architecture is built natively or re-signed.

The CLI version stays in `cli/internal/app/VERSION` while Go exists. One build ID is injected into both executables.

`Formula/botlake.rb` describes the last tagged archive and still builds Go. The recipe for the release that retires Go is in the [release procedure](../cli-release.md).

## Hand-written on purpose

| Piece | Why no library does it |
| --- | --- |
| JSON span scanner and frame splice | A forwarded value must keep its number tokens. Every parser in reach decodes them. |
| Bounded line framer | `Ndjson` parses each line and ends a line at a bare CR. |
| stderr log sink | Bounded FIFO, drop accounting, writes off the JavaScript thread, one write per line on a pipe. Formatting is Effect's structured logger. |
| Native custody, owned jobs and lake spawn | The child needs existing descriptors, and custody must be the only reaper. Effect's `ChildProcess` offers neither. |
| `node:net` listener | Platform socket server shutdown can wait indefinitely for a stalled reader; the library reports short writes before their callbacks. |
| `node:http` transport | `fetch` queues silently beyond 256 requests. The reply body is still an Effect `Stream`. |
| Supervisor exit policy | Second-signal fence, fatal reporting budget and lost-lock handling have no library equivalent. |
| Member machine, relay translator, registry | Pure functions; a library would add nothing. |

Where an Effect module almost fits but a contract property would need a workaround, the adapter keeps the Node API behind its port and the defect is reported upstream. Library internals are not patched or wrapped.

## Seams kept for later

| Later work | Seam |
| --- | --- |
| Lake pools | The lifecycle machine belongs to a member. `LakeHost` is the port that carries members, and the standalone adapter carries one. The database lease is already a per-member descriptor handed to the host. |
| Custody that outlives the supervisor | The custody crate has no dependency on N-API and speaks in messages, so a separate process could host it. |
| Restoring lakes after a supervisor restart | Membership changes pass through one registry module, which is where persistence would attach. |
| Backoff for a lake that keeps crashing | Recovery count and last exit are already tracked per member. |

## Differences from the Go supervisor

The Go supervisor is not the compatibility oracle: the compatibility suite does not compare its bytes or error prose. These are the differences in behaviour that someone comparing the two by hand will notice. The section goes when Go does, and its content moves to that release's changelog.

| Area | Go | Bun | Why |
| --- | --- | --- | --- |
| Request-line deadline | The scanner emits pending bytes on read timeout as if at EOF | Close without dispatch | A paused sender has not finished the command |
| Invocation payload | Decoded and re-encoded, rounding integers beyond 2^53 | Forwarded as received with the injected keys replaced | Faithful to the caller |
| Caller disconnect | Starts watching the caller only after a 200 response opens; does not cancel a pending upstream open or rejection read | Aborts a quiet or pending exchange promptly | Frees lake work nobody is waiting for |
| Exit after `stopped` | Unbounded wait | Bounded, then kill and reap | A hung runner cannot pin the lease |
| Crashed lake logs | Deleted on exit | Last few kept; every unintentional exit logged | Diagnosis |
| Unconfirmed install exit | No workspace fence | Refuse further starts on that workspace for this supervisor’s lifetime | A rejected wait is not proof the installer stopped changing the workspace |
| Install output | Unbounded combined output | Up to 1 MiB retained, with an explicit elision marker | Install diagnostics cannot exhaust supervisor memory or the temporary volume |
| Install locking | Holds the global lifecycle lock | Per-workspace lock | Other lakes can recover meanwhile |
| Redirects from a lake | Followed | Not followed | A lake never redirects |
| Lost instance lock | Continues serving if the lock path is replaced | Reports live custody and exits without unlinking the socket | The supervisor no longer has exclusive ownership |
| Orphan watchdog | `BUN_FEATURE_FLAG_NO_ORPHANS` means nothing | `start` refuses while it is defined, whatever its value | Custody must be the only reaper of its children, and a wrong guess at how Bun reads the value would be silent |
| Supervisor stderr failure | A write to a closed pipe can terminate the supervisor with SIGPIPE | Drop and count failed writes; keep serving even if the reader stalls | Losing logs must not lose lakes or custody |
| Supervisor-fatal exit | Panic, exit 2 | Orphan report, non-zero exit | Diagnosis |
| Child stdin | Supplied string uses a pipe | Nonempty input is staged on a private, unlinked file, read-only and seekable; empty input uses `/dev/null` | Deliver bytes then EOF without holding a feeder per quiet child |
| Launch idempotence | Missing and empty variables compare equal | Structural comparison | Correctness |
| Custody exit-observation failure | A blocking reap starts unclaimed, so a cancel can signal while the leader is reaped | The child stays cancellable; its exit is polled without blocking and the reap is claimed under the lock | A PGID is never signalled after its anchor is released, and no thread waits per child |
| Shared custody observer exit | Waiters are per child; a panic exits the supervisor | A failed shared observer is visible on each custody and new launches are refused; existing waits retain their anchors | The shared backend fault must not masquerade as healthy per-workspace custody |
| Lost custody wait status | Escalation continues and the stop reflects the group scan | The handle is fenced from signals and the stop is uncertain | Nothing proves which process a later signal would reach |
| Panic in custody | The supervisor exits | That workspace's custody refuses launches and reports the fault | The failure stays in the smallest safe scope |
| Workspace paths | Preserves the caller's component case on a case-insensitive filesystem | Uses the spelling returned by the platform's canonicalization | One workspace identity for alternate spellings of the same path |
| Command lookup | Lexically cleans `PATH` entries and tests non-directory entries | Resolves entries as written and accepts executable regular files only | Respect the filesystem’s path resolution and skip special files |
| Child environment entries | A NUL byte fails the start with `exec`'s message; a name containing `=` is passed through | Either is a launch failure from the spawn layer | Neither entry has one faithful meaning |
| Missing admin home (`BL_HOME` and `HOME` empty) | Panics | Reports a local CLI error and exits 1, without connecting | Invalid caller configuration is not a supervisor failure |
| Invalid `BL_ERROR_FORMAT` | Uses the default format | Rejects command handlers before acting; help and version still work offline | A misspelt format is a configuration error, not a request for the default |
| Inspection | None | `inspect` operation and command | Diagnosis |
| Eval group stop failure | Reports the interrupt or deadline | Reports that stopping the evaluator's process group failed, with the reason | The group's state is unknown |
| Bin plan member names | Matched case-insensitively | Matched exactly; a differently cased member leaves the plan malformed | An ambiguous plan fails loudly |
| Member names in strictly decoded JSON (request envelope, typed payloads, lake replies, invocation frames) | Matched case-insensitively; a repeated member keeps the last value | Matched exactly; a repeated member is refused | No consumer relies on either; an ambiguous message fails loudly |
| Malformed UTF-8 inside a JSON string | Replaced with U+FFFD | Refused as malformed JSON | Raw values are forwarded, so they must be valid as received |
| Legacy host | Dead code remains | Not ported | Unreachable since the standalone cutover |
| Result inside a stream | Written after the opener | Response ended without a terminal | One terminal per response |
| Exit observed during startup | A buffered ready may still publish, then recovery starts | The start fails; the generation is never published | Never publish an exited process |
| Invalid stop reply, or a reply read error during a stop | Returns without waiting for the runner | Kills and reaps, then reports | A runner left behind keeps the lease |
| Unexpected reply while ready | Reported by the next stop | Logged on arrival. An unsolicited `stopped` or `failed` also starts the bounded wait for exit: a runner still alive after it is killed and reaped, and the exit is handled as unintentional | The next stop is unrelated, and a runner that says it stopped is no longer serving |
| Start during shutdown | Waits on the lifecycle lock, then races supervisor exit; a lake started in this window is abandoned | Refused with `supervisor is stopping` | Nothing may start once teardown begins |
| Exited member routing | Routable until recovery holds the lifecycle lock | Withdrawn when exit handling publishes the exit, after reply grace and artifact and lease checks but before taking the recovery lock | Reduces the window for requests to meet a dead socket |
| Second termination signal | Ignored until shutdown finishes | Fences further teardown, logs member state and exits 1 with at most 100 ms for the final write | An operator can always stop a stuck shutdown |

## Tests

| Kind | Scope | Run with |
| --- | --- | --- |
| Unit | Domain and application over in-memory Layers with a test clock; protocol vectors; Rust crates, including recorded custody traces | `bun run test:botlake`, `cargo test --manifest-path cli/Cargo.toml --workspace --locked` |
| Contract | Each adapter against real sockets and processes: listener, transport, start, lake host, custody bridge, wait ownership under churn, the 310 s quiet stream, a stalled filesystem, a failing trace exporter | [Supervisor checks outside the suites](../development.md#supervisor-checks-outside-the-suites) |
| Blackbox | The existing suite against the Bun supervisor and admin | `bun run test` |
| Compatibility | Wire-facing blackbox cases with Go admin v0.3.5, `bl` v0.3.4 and published Core 0.7.5 | `bun run test:compat` |
| Soak | Continuous events and a quiet wait, a custody process whose handle and output survive other lakes restarting, a failed recovery, a responsive sibling | `scripts/supervisor-soak.ts` |

Unit tests are kept, unlike the usual cycle of deleting them, because a long-lived supervisor needs a fast regression check. Contract tests stay few. Most of them are outside `bun test`, so run them by name.

The vectors under `cli/botlake/test/vectors/` are protocol cases: a request and the frames it must produce, compared as JSON values with number tokens intact, plus ordering and limits. Many were first captured from Go; a case that pinned only Go's bytes or prose has no place there. The custody traces are the ledger's regression oracle.

The Go supervisor still builds, and the blackbox fixture can still select it, so the two can be run side by side by hand. No compatibility check compares against it. [Compare the Go and Bun supervisors](../supervisor-comparison.md) shows how; the same database cannot be live under two supervisors, so each gets its own home and database copy.

A soak passes on conditions fixed before it starts: no lost event or handle, no unsolicited disconnect, and no continued growth in memory, descriptors, threads, native records or queue depth after warm-up. Terminal records kept until acknowledgement are not leaks. The [soak driver](../../../scripts/supervisor-soak.ts) records its numerical policy before startup, compares like phases (steady and paused reader) and counts the owner's ledger records, not private key reservations. The workload uses one custody key throughout. The soak that counts for a release runs for 24 hours on the candidate built from a clean archive.

## Effect-native rework

The first implementation was verified against Go transcripts, along with the suites, adapter contracts, installed-artifact smoke, short soaks on macOS arm64 and a subset on Linux arm64. That candidate is superseded; its measurements and soak reports do not qualify this one.

The rework uses the span scanner and Effect Schema for wire validation, Effect services and Layers for the daemon, and bounded request spans with optional trace export. The listener remains on `node:net` after the stalled-write checks; the admin client uses Effect Socket, and the lake reply and HTTP body adapters expose Effect Streams. Filesystem checks run off the JavaScript thread except for the launch and socket operations described above. The adapter contracts verify these choices; the released `bl` and Core compatibility suite replaces Go transcript comparison.

Before the release decision:

- Requalify the reworked candidate: every suite and contract, the compatibility suite, the Linux arm64 subset, the installed-artifact smoke from a clean archive, and its 24-hour soak.
- Review the change as a whole and walk through it with the owner, comparing both supervisors by hand.

Decisions left to the owner:

- Whether Linux ships. Linux x64 and macOS x64 are unverified.
- Whether the memory and raw relay tail latency in [measurements](../LIMITS.md#measurements) are acceptable. No memory ratio to Go is agreed.
- Backoff for a lake that keeps crashing, restoring lakes after a supervisor restart, and a custody broker that outlives the supervisor. Each has a [seam](#seams-kept-for-later).
- Whether to bound orderly shutdown when a lifecycle operation cannot finish, and whether to move runner launch off the JavaScript thread.
- The name of the trace export variable.

Removing Go, in the release that retires it:

- Pass the compatibility suite and the blackbox suite on the candidate first.
- Move `cli/internal/app/VERSION` to `cli/VERSION` before deleting the Go tree. Update its readers, including `scripts/verify-release.ts` and the Bun entrypoints. Only Go reads `cli/internal/app/completions.zsh`.
- Retire or adapt tooling that runs Go: `scripts/admin-benchmark.ts` starts a Go supervisor, and `scripts/build-cli.ts` builds `botlake-go`.
- Then delete `cli/cmd`, `cli/internal`, `cli/go.mod`, `cli/go.sum`, `check:go`, the Go toolchain pin and the fixture's Go selection.
- Move [the differences from Go](#differences-from-the-go-supervisor) into the changelog.
- Change `Formula/botlake.rb` as the [release procedure](../cli-release.md) describes. Replace its `botlake completions zsh` assertion with checks for `bl --completions zsh` and `botlake --completions zsh`.

Residual risks:

| Risk | Handling |
| --- | --- |
| Another reaper in the process takes a custody wait status | The wait proof per platform; `start` refuses while `BUN_FEATURE_FLAG_NO_ORPHANS` is defined. |
| The embedded addon is extracted to the temporary directory at load | Botlake extracts it itself: one content-addressed copy per user, published by rename. Bun's own extraction (1.4.2 to at least 1.4.5) names scratch files from the clock, so concurrent cold starts collided and failed with `ERR_DLOPEN_FAILED`. Checked under a service-like environment; a failure names the path. |
| Effect 4 platform modules are marked unstable | Pinned and confined to adapters, each behind a port with a contract test. |
| A schema is stricter or looser than a released peer | The compatibility suite runs before and after the wire change. |
| The trace exporter stalls or grows when its endpoint is down | Contracts with unreachable and stalled endpoints check serving, queue bounds, and distinct failure and overflow counts. Check the shared shutdown deadline with a stalled collector and blocked stderr, including a second signal during trace flush. |
| A lake that crashes after every start loops forever | Kept as in Go, one replacement per exit. Every exit is logged and counted in `inspect`. |

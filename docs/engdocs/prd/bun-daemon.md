# Bun supervisor migration

Replace the Go `botlake` executable with a Bun implementation built on Effect and XState, keeping the Rust `bl` client. This is a parity port: both wire protocols stay at version 1, so the Go and Bun supervisors can run side by side until a release retires Go.

## Goals

- `botlake start` and the admin commands run on Bun, with the same observable behaviour as Go except for the [recorded divergences](#intended-divergences).
- Logic that `bl` and `botlake` both need has one definition, in a Rust crate.
- Most behaviour is covered by fast unit tests over pure code and in-memory ports. Real processes are needed only for a small set of contract tests and the existing blackbox suite.
- A supervisor that holds connections and processes for days fails loudly and can be inspected while running.

Out of scope: lake pools, a custody broker that outlives the supervisor, and any change to `runner.ts` or the lake wire protocol. The first two have [seams](#seams-kept-for-later).

## Evidence

Four throwaway spikes on macOS arm64 with Bun 1.4.2 informed these decisions. No spike ran on Linux.

| Finding | Decision it drives |
| --- | --- |
| Bun reaps a child before JavaScript sees the exit, so the Go guarantee that an unreaped group leader pins its PGID cannot be rebuilt in JavaScript. Children spawned natively stayed waitable. | Custody is native. |
| `Bun.listen` closes the connection on a client half-close and lost a delayed reply. `node:net` with `allowHalfOpen` did not. | The listener uses `node:net`. |
| `fetch` over a Unix socket held `events` and `await` open through 310 s of silence. Bun documents a global limit of 256 simultaneous fetches, with the rest queued silently. | The transport is chosen by a saturation probe; a slow regression test keeps proving quiet streams survive. |
| Parsing and re-encoding a frame rounded `9007199254740993` and rewrote item bytes. | The relay forwards raw value spans. |
| `bun:ffi` is documented as experimental. An N-API addon loaded from source and from a compiled executable on arm64 and x64. | The bridge is a narrow N-API addon. |
| Compiled with bytecode, warm `botlake status` took about 8 ms against 6 ms for Go; from source with Effect imported eagerly it took about 64 ms. | Ship a compiled executable and keep admin commands off the supervisor's import graph. |
| `process.execve` preserved PID, terminal and exit status. | `bin run` needs no native helper. |
| The relay spike matched Go at concurrency 1, 8 and 32. The [implemented relay](../LIMITS.md#measurements) misses the raw c8 tail target. Idle memory after load was 76 MiB against 22 MiB. | No Rust relay. Memory is measured again on the real implementation. |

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
| Domain | Wire codecs for both protocols, the member lifecycle machine, the relay translator, the member registry | No I/O, timers or imports from adapters. |
| Ports | `Listener`, `LakeHost`, `LakeTransport`, `Lease`, `Custody`, `Jobs`, `SupervisorEnv` | Each states who owns and who releases its resources. |
| Application | Operation dispatch, the lifecycle lock, crash recovery, shutdown, inspection | Effect is the only runtime: scopes, deadlines, cancellation and logging. |
| Adapters | `node:net` listener, `node:http` relay, lake child spawn, addon bindings | Runtime APIs do not leak past this layer. |
| Entrypoints | `start`, admin commands | Admin commands import the supervisor only for `start`. |

The supervisor never imports `@botlake/core`. Each lake installs its own Core, so the supervisor carries its own definition of lake wire version 1.

### Source layout

```text
cli/
  Cargo.toml            workspace
  bl/                   existing client
  crates/context/       Git and workspace discovery, used by bl and the addon
  crates/custody/       process custody, pure Rust: platform layer, then ledger
  crates/node/          N-API binding: context, custody, owned jobs, flock
  botlake/              Bun package with its own lockfile
    src/{domain,ports,application,adapters,entrypoints}/
  cmd/, internal/       Go reference, removed after the release decision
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

### Relay

The transport is a port, and the adapter is `node:http` with `socketPath` and no agent. A saturation probe (`cli/botlake/test/contract/transport/saturation-probe.ts`) held 300 quiet exchanges against one lake, then invoked another, on Bun 1.4.2 from source and compiled. `fetch` delivered 256 and queued the rest silently, including the other lake's call; setting `BUN_CONFIG_MAX_HTTP_REQUESTS` inside the process had no effect, so raising it would need the variable at process start. `node:http` delivered 3,000 with the other lake answering in milliseconds and has no runtime queue to strip from children. The transport gets no idle timeout. The supervisor counts open upstream exchanges, refuses loudly at its own limit of 1,024 before anything is sent, and reports the count in `inspect`.

Requests use no keep-alive, timeout or redirects. The invocation's scope owns the HTTP request from before response headers and destroys it on exit.

A bounded byte framer splits NDJSON at 16 MiB per frame. A small scanner locates the top-level members of each frame, validates the envelope strictly, reads the short members and forwards `value` and `error` as the original bytes. It pulls a bounded amount per connection, so a stalled reader cannot grow a queue.

The same scanner builds the outgoing payload. It reads the caller's `workspace` override, removes every occurrence of `workspace`, `request_id`, `generation` and `invocation_id`, including escaped spellings, and writes each once.

The translator is a pure function from lake frames and drain state to client frames. It preserves:

- at most one terminal frame, and the opener before it;
- `not-admitted` for a request refused at the door and `uncertain` for one interrupted after admission;
- no fabricated terminal when the lake disappears without a drain.

### Listener

`node:net` with `allowHalfOpen`. Each connection gets an absolute 10 s deadline and a 4 MiB cap for its request line, then no deadline. Writes honour backpressure. The supervisor tracks accepted connections and ends stragglers explicitly at shutdown, because closing the listener leaves them open.

LF or peer EOF can complete a line. The initial deadline discards any partial line without dispatch; expiry is not peer EOF.

A read end-of-file counts as a caller disconnect for `invoke` and `lake-install-start` only, as in Go. A write error is a disconnect for every operation. A disconnect abandons the reply, never a custody reservation or its cleanup.

The socket is bound under a `0177` umask, restored before the ready line, so there is no window where the socket is world-accessible.

No stream has an idle timeout. A lake restart ends the streams that lake was serving with a typed terminal; connections to other lakes and custody are untouched.

### Lake host

`SupervisorEnv` owns the environment for future runner and custody launches. `env-add` and `env-remove` replace that snapshot, not the caller environment captured for a lake or install.

`LakeHost` starts a member and hands back its control channel, reply channel and exit. The standalone adapter spawns `bun runner.ts` with the control pipe on stdin, replies on descriptor 3 and the locked database lease on descriptor 4, resolving `bun` through the supervisor's current `PATH`.

Two changes from Go:

- After `stopped`, end-of-file or `failed`, Go waits for the process to exit with no bound. A runner that hangs there pins the lease and blocks all later lifecycle work. The standalone adapter grants two seconds for exit, then kills and reaps. Its exit record includes the phase, generation and whether a fresh descriptor could acquire the lease after reap. No replacement is published on an assumed exit.
- Go deletes a lake's run directory, and with it `runtime.log`, when the process exits. The standalone adapter keeps the three most recent crash logs under `<home>/lake-crashes/` and logs every unintentional exit with generation, status and uptime.

`lake start --install` runs the install under a per-workspace lock outside the global lifecycle lock, then rechecks membership. In Go a two-minute install blocks crash recovery of every other lake. Capture stdout and stderr together. Keep at most 1 MiB of diagnostic bytes and mark any elision; continue draining so output volume alone does not change the exit verdict. After the leader exits, wait up to two seconds for EOF, as Go does. If the native wait fails after spawning and cannot confirm exit, the workspace cannot be started again in this supervisor: the install may still be modifying it. Other workspaces remain available.

### Custody

The whole custody service is ported from Go to a Rust crate: reservations, records, tombstones, launch, the cancel and reap fence, TERM then KILL escalation, and group scanning. Go holds all of that under one mutex, and splitting it across a language boundary would mean inventing a protocol between the halves.

The crate has two layers. The platform layer owns spawn, observation, signals, group scans and reaping. The ledger sits on a platform trait, so it is tested against a fake and against traces captured from Go.

- The crate spawns with `posix_spawn` and `POSIX_SPAWN_SETPGROUP`, and observes exit without reaping. If the leader exits before any cancel, its exit is claimed and reaped at once and a later cancel waits for that fact instead of signalling; if cancel wins, the unreaped leader anchors the PGID until the last group signal and scan. A PGID is never scanned or signalled after its anchor is released.
- Children start clean: default signal dispositions, an empty signal mask and no inherited descriptors beyond those intended. Bun ignores `SIGPIPE`, and a raw `posix_spawn` would pass that on. A leaked lease descriptor in a long-lived child would block that lake from restarting. Every descriptor the addon opens is close-on-exec.
- Its API is message-shaped and takes the `process.*` payload bytes as they arrive. Rust decodes them strictly and returns the result. TypeScript relays and holds no process state or second schema.
- No call blocks the JavaScript thread, and no thread or task slot is held per live child. One native observer serves all children. Cancel and shutdown complete asynchronously. The ledger module documentation (`cli/crates/custody/src/ledger/mod.rs`) states which calls answer at once and which complete later.
- Panics are contained at entrypoints and in native threads, and the addon is always built with unwinding. A poisoned ledger faults that workspace's custody: launches are refused loudly and `status` and `inspect` say so.
- The supervisor passes its environment explicitly on each launch, because `env add` and `env remove` change JavaScript's view and may not change the C environment. A bare command name resolves against that environment's `PATH`, with Go's executable and relative-path (`ErrDot`) rules. Go's `exec.Command` actually does lookup before applying the child environment.
- Exit facts keep Go's shape, including signal names, from per-platform tables.
- Launch idempotence compares specifications structurally and keys reservations by the owner and key pair. Go's comparison conflates a missing variable with an empty one.

The Linux backend needs glibc 2.34+ (`posix_spawn_file_actions_addclosefrom_np`), Linux 5.4+ (`waitid(P_PIDFD)`) and a visible `/proc` process table. Run the real-process contracts with `cargo test --manifest-path cli/Cargo.toml -p botlake-custody` and the interpreted/compiled wait proof with `bun cli/crates/custody/proof/run.ts`. In a container use a reaping init and a non-root user.

Wait ownership is a precondition, not something to detect afterwards. Nothing else in the process may reap custody's children. Launch Bun in its default mode with `BUN_FEATURE_FLAG_NO_ORPHANS` unset; the opt-in Linux watchdog has a wait-any path and is not supported for in-process custody. `botlake start` refuses to run while that variable is defined, whatever its value, before it takes the instance lock. A contract test proves that under Bun child churn on each supported platform. If it fails on a platform, custody is not shipped there in-process. At runtime a lost wait status fences that handle from further signals and reports the stop as uncertain; it cannot make an earlier signal safe.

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

Admin commands load the addon only when they need it: for Git discovery when no workspace is given, and for `lake eval`. If measurement shows that loading it costs more than 5 ms warm, or it cannot be made reliable from a clean install, discovery is ported to TypeScript instead and both implementations run one shared corpus of cases.

Custody requests and jobs use a shared native executor and exit observer. A terminal failure of that shared observer is visible in every instance’s fault state and refuses new launches and jobs; failure to observe one PID is local to that handle. Parked completions hold no worker thread. Only the promise settlement belongs to the calling N-API environment. Run `bun cli/botlake/test/contract/custody/run.ts` for the source and embedded-addon contracts (including teardown); on Linux use a non-root container with a reaping init.

If the addon fails to load, the command says which file it tried and why, and exits non-zero.

### Admin commands

One `botlake` executable. Help text, flag handling, exit codes and output match Go. Results are rendered from the original bytes, so large numbers survive. `bin run` replaces the process with `process.execve`. `lake eval` keeps the result on descriptor 3 and the overall deadline. The client keeps Go's one second connect limit and thirty second deadline, extended for an install.

### Failure and inspection

Any supervisor exit is expensive. Lake membership is in memory, so a restarted supervisor comes back empty, and an orderly shutdown terminates every custody tree. Failures are therefore contained in the smallest scope that is still safe.

| Scope | Examples | Response |
| --- | --- | --- |
| One request | Malformed frame, relay protocol violation, write error | The caller gets an error frame or end-of-file as Go would give. The cause is logged. |
| One lake | Bad handshake, failed restart, runner crash | That member fails and follows the recovery policy. Other members continue. |
| One custody handle | Lost wait status, failed signal | That handle is fenced and reported as uncertain. |
| One workspace's custody | Poisoned ledger | Launches there are refused loudly. Existing children are left alone. |
| Supervisor | Lost the instance lock, listener dead, registry corrupt | Refuse new launches, log every live custody handle with owner, key, PID, PGID and output paths, then exit non-zero without terminating custody trees. The report has a two-second budget; if a ledger cannot be read, log which workspace could not be reported. A Go panic leaves them alive in the same way. |

Orderly teardown of custody happens only on `stop` and on the first termination signal. Shutdown has one idempotent owner: acknowledge, refuse new starts and recovery, drain lakes in parallel while `process.*` stays available, then stop custody, end accepted sockets, unlink the socket and release the lock last. A second signal fences further teardown, attempts to log the current state and exits 1 without waiting for shutdown.

Fatal reporting closes admission without invoking orderly shutdown. If custody cannot report within two seconds, log the incomplete report and still exit non-zero.

Expected failures are typed errors. Essential fibers are joined or observed, since a forked fiber that fails does not fail its parent.

Logs are JSON lines on stderr, never on the stream that carries the ready line. Every lifecycle transition, relay anomaly and custody anomaly carries the member, generation, request ID and invocation ID that apply.

Stderr writes run off the JavaScript thread, one at a time in FIFO order, without changing flags on the inherited descriptor. Already queued regular-file lines can share a write (up to 64 KiB, or one larger line); pipes keep individual writes. A failed write or a full 1 MiB queue drops the affected source line, not the request. Only exit diagnostics can use an additional 1 MiB of headroom in the same FIFO; a saturated ordinary queue cannot consume that reserve. After a successful write, one warning reports unreported drops; for a file batch it follows the whole batch. A stalled reader cannot block serving. Shutdown attempts the last lines, but never waits indefinitely for a reader: fatal reporting and its flush share two seconds (100 ms reserved for the final diagnostic); an orderly exit allows two seconds after teardown and a second signal allows only the final 100 ms. A pipe that never drains cannot receive an orphan report.

A new read-only operation, `inspect`, with a matching `botlake inspect` command, reports for the running supervisor:

- `logging`: cumulative dropped lines, last stderr write error and buffered source bytes (including the in-flight write);
- runtime and its version, CLI version, addon path and uptime;
- member state, generation, live PID, recovery count, last exit and up to 16 recent transitions per member;
- in-flight invocations from admission to terminal: age, phase, whether streaming, waiting for upstream data or blocked on client backpressure;
- open connections, upstream exchanges against the limit, userspace bytes queued at the listener, HTTP transport and relay, active custody processes and custody faults, memory.

The snapshot samples at most 64 entries each for members, invocations, active custody processes and faulted workspaces. Invocation samples are retained at admission. Long identifiers are truncated. Inspection does not take the lifecycle lock and holds no environment values, launch specifications or output.

`status` keeps its Go shape while custody is healthy. A workspace custody fault adds `custodyFaults`, keyed by canonical workspace path. `inspect` reports affected workspaces but does not include native panic text. Member, invocation and custody samples report totals, so truncation is visible.

### Shipping

`bun build --compile --bytecode --no-compile-autoload-dotenv --no-compile-autoload-bunfig` produces one `botlake` file with the addon embedded. Compiled executables otherwise load `.env` and `bunfig.toml` from the working directory by default, which would leak a workspace's settings into every lake and managed process. The blackbox fixture uses the same kind of artifact so tests exercise what ships.

The artifact is checked from a clean install under a service-like `PATH`, home and working directory, with no checkout and no global Core. Each architecture is built natively or re-signed.

The CLI version stays in `cli/internal/app/VERSION` while Go exists. One build ID is injected into both executables.

`Formula/botlake.rb` is the live tap and describes a tagged archive, so this change does not touch it. The new recipe is written into the release procedure for the release that retires Go.

## Seams kept for later

| Later work | Seam |
| --- | --- |
| Lake pools | The lifecycle machine belongs to a member. `LakeHost` is the port that carries members, and the standalone adapter carries one. The database lease is already a per-member descriptor handed to the host. |
| Custody that outlives the supervisor | The custody crate has no dependency on N-API and speaks in messages, so a separate process could host it. |
| Restoring lakes after a supervisor restart | Membership changes pass through one registry module, which is where persistence would attach. |
| Backoff for a lake that keeps crashing | Recovery count and last exit are already tracked per member. |

## Intended divergences

Each is recorded in a machine-readable list that the parity tool uses as its allowlist. The list names specific fields and cases, never whole responses.

| Area | Go | Bun | Why |
| --- | --- | --- | --- |
| Request-line deadline | The scanner emits pending bytes on read timeout as if at EOF | Close without dispatch | A paused sender has not finished the command |
| Invocation payload | Decoded and re-encoded, rounding integers beyond 2^53 | Forwarded as received with the injected keys replaced | Faithful to the caller |
| Result and error envelopes | Compacted and HTML-escaped | Forwarded as received | Same JSON value, fewer rewrites |
| Caller disconnect | A quiet upstream is not aborted until its next frame | Aborted promptly | Frees lake work nobody is waiting for |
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
| Child command lookup | Bare name resolved before setting the child environment | Same lookup rules against the supplied child `PATH` | The supervisor passes its current environment explicitly |
| Launch idempotence | Missing and empty variables compare equal | Structural comparison | Correctness |
| Custody exit-observation failure | A blocking reap starts unclaimed, so a cancel can signal while the leader is reaped | The child stays cancellable; its exit is polled without blocking and the reap is claimed under the lock | A PGID is never signalled after its anchor is released, and no thread waits per child |
| Shared custody observer exit | Waiters are per child; a panic exits the supervisor | A failed shared observer is visible on each custody and new launches are refused; existing waits retain their anchors | The shared backend fault must not masquerade as healthy per-workspace custody |
| Lost custody wait status | Escalation continues and the stop reflects the group scan | The handle is fenced from signals and the stop is uncertain | Nothing proves which process a later signal would reach |
| Panic in custody | The supervisor exits | That workspace's custody refuses launches and reports the fault | The failure stays in the smallest safe scope |
| Child environment entries | A NUL byte fails the start with `exec`'s message; a name containing `=` is passed through | Either is a launch failure from the spawn layer | Neither entry has one faithful meaning |
| Missing admin home (`BL_HOME` and `HOME` empty) | Panics | Reports a local CLI error and exits 1, without connecting | Invalid caller configuration is not a supervisor failure |
| Inspection | None | `inspect` operation and command | Diagnosis |
| Eval group stop failure | Reports the interrupt or deadline | Reports that stopping the evaluator's process group failed, with the reason | The group's state is unknown |
| Bin plan member names | Matched case-insensitively | Matched exactly; a differently cased member leaves the plan malformed | An ambiguous plan fails loudly |
| Bin environment order | Bytewise | Bytewise, except integer-like names first | `process.execve` takes an object |
| Decoder messages | Go's JSON error prose | Bun's decoder prose with the same frame shape and code | No consumer depends on the prose |
| Member names in strictly decoded JSON (request envelope, typed payloads, lake replies, invocation frames) | Matched case-insensitively; a repeated member keeps the last value | Matched exactly; a repeated member is refused | No consumer relies on either; an ambiguous message fails loudly |
| Malformed UTF-8 inside a JSON string | Replaced with U+FFFD | Refused as malformed JSON | Raw values are forwarded, so they must be valid as received |
| Legacy host | Dead code remains | Not ported | Unreachable since the standalone cutover |
| Result inside a stream | Written after the opener | Response ended without a terminal | One terminal per response |
| Exit observed during startup | A buffered ready may still publish, then recovery starts | The start fails; the generation is never published | Never publish an exited process |
| Invalid stop reply, or a reply read error during a stop | Returns without waiting for the runner | Kills and reaps, then reports | A runner left behind keeps the lease |
| Unexpected reply while ready | Reported by the next stop | Logged on arrival. An unsolicited `stopped` or `failed` also starts the bounded wait for exit: a runner still alive after it is killed and reaped, and the exit is handled as unintentional | The next stop is unrelated, and a runner that says it stopped is no longer serving |
| Start during shutdown | Waits on the lifecycle lock, then races supervisor exit; a lake started in this window is abandoned | Refused with `supervisor is stopping` | Nothing may start once teardown begins |
| Exited member routing | Routable until recovery holds the lifecycle lock | Withdrawn when the exit is observed | Requests do not meet a dead socket |
| Second termination signal | Ignored until shutdown finishes | Fences further teardown, logs member state and exits 1 with at most 100 ms for the final write | An operator can always stop a stuck shutdown |

## Parity

The fixture selects the supervisor and the admin client independently, at every call site that starts a supervisor or runs an admin command. Because the wire is unchanged, each pairing is a test:

| Supervisor | Admin | Proves          |
| ---------- | ----- | --------------- |
| Go         | Go    | Baseline        |
| Bun        | Go    | Supervisor port |
| Go         | Bun   | Admin port      |
| Bun        | Bun   | What ships      |

A transcript tool replays scripted wire and CLI sessions against both supervisors and reports differences outside the allowlist. It sends and compares raw bytes, and compares forwarded values as JSON tokens without rounding numbers. Normalizing PIDs, paths and identifiers keeps their equalities and inequalities across records, and keeps line order, omitted versus null, stdout versus stderr, and terminal frame versus end-of-file. A supervisor killed by the fixture's watchdog is a failure, not a clean stop.

Go has no unit tests, so traces captured from the Go binary are the oracle: wire vectors for the codecs, lifecycle frames for the translator, and custody traces for the Rust ledger. They live in tracked fixture directories.

The same database cannot be live under two supervisors. Side-by-side runs use separate homes and separate database copies.

Go remains buildable and selectable in this change. Removing it, moving `VERSION` and changing the Homebrew formula follow the release decision.

## Tests

| Kind | Scope | Kept |
| --- | --- | --- |
| Unit | Domain and application over in-memory ports with a test clock; Rust crates | Yes. This departs from the usual cycle of deleting unit tests, because parity for a long-lived supervisor needs a fast regression check. |
| Contract | Each adapter against real sockets and processes: descriptors, dispositions and mask seen by a custody child and a lake child, wait ownership under churn, a 310 s quiet stream, transport saturation | Yes, small in number. |
| Blackbox | The existing suite across the pairings above | Yes. |
| Soak | Continuous events and a quiet wait, a custody process whose handle and output survive other lakes restarting, a failed recovery, a responsive sibling | Run for at least 24 hours on the candidate. |

An early 24-hour run starts as soon as the soak script exists, as a warning. The run that counts is the candidate's: it starts from the clean-archive build, after the refactor.

The soak passes on conditions agreed before it starts: no lost event or handle, no unsolicited disconnect, and no continued growth in memory, descriptors, threads, native records or queue depth after warm-up. Terminal records kept until acknowledgement are not leaks. The [soak driver](../../../scripts/supervisor-soak.ts) records its numerical policy before startup. It compares like phases (steady and paused reader) and counts the owner’s ledger records, not private key reservations. The workload uses one custody key throughout.

## Risks

| Risk | Handling |
| --- | --- |
| No Linux evidence | The custody platform contracts and the addon load run on Linux arm64 in a container early, with a reaping init and a non-root user. Linux x64 is unverified here; the change description says so and Linux does not ship until it is. |
| Another reaper in the process takes a custody wait status | A precondition proved per platform before custody is built on it. |
| The runtime's connection limit starves another lake | Saturation probe before the transport is chosen; the supervisor's own counted limit. |
| Embedded addon is extracted to the temporary directory at load | Verified under a service-like environment; failure names the path. |
| Memory higher than Go, or growth under slow readers | Bounded reads per connection; measured on the real supervisor and in the soak. |
| Effect 4 platform modules are marked unstable | Pinned and confined to adapters. |
| A lake that crashes after every start loops forever | Kept as in Go, one replacement per exit. Every exit is logged and counted in `inspect`. |

## Sequence

Foundations:

1. Scaffold the package, logging, the build and the fixture switch.
2. Create the Rust workspace, the context crate and the addon; prove the compiled artifact loads it, on macOS and in a Linux container.
3. Build the parity tool and capture the Go baseline.

Native custody and the pure domain proceed in parallel:

4. Custody platform layer, with its contracts on macOS and Linux and the wait-ownership proof.
5. Custody ledger against the Go traces.
6. Addon binding for custody and owned jobs.
7. Wire codecs, framer and scanner.
8. Member machine, relay translator and registry.
9. Listener adapter.
10. Lake host adapter.
11. Lake transport, chosen by the saturation probe.

Assembly:

12. Supervisor application and `start`, passing the blackbox cases that need no custody.
13. Custody integration, passing the rest.
14. Checkpoint review.
15. Admin commands, then `bin` and `eval`. These start as soon as the codecs exist and run against the Go supervisor.

Verification and delivery:

16. Full parity pass across the pairings.
17. Performance and resource measurements.
18. Write the soak, pass a short one and start an early 24-hour run.
19. Package, and make Bun the default build.
20. Refactor, then align the docs.
21. Build and verify from a clean archive; start the candidate soak from that build.
22. High-level review, then open the pull request.
23. Walk through the change and compare both supervisors by hand, once the candidate soak has passed.
24. After that decision: remove Go and release.

Changes integrate one at a time onto the feature branch, each rebased and retested on the integrated tip.

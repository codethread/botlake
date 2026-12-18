# Changelog

All notable changes to Botlake CLI are documented in this file.

## 0.6.0 - 2026-12-18

### Added

- Inspect, total and redact retained agent activity (0454417)

  Activity show opens a call pair with optional nearby events and bounded body chunks. Activity totals reads daily measurements even when the text store is unavailable. Search reports gaps and supports run, task, time and field filters. Activity redact hides selected text while retaining measurements. Activity status reports queue and store state. The inbound request limit rises to 16 MiB. Response limits are unchanged.

  - **Breaking:** Legacy Activity SQL needs the explicit stopped migration. Startup does not convert existing lakes. Activity routine and detail windows replace per-stream expiry.
  - **Adoption (required):** Before upgrading an existing Agents lake to runtime 0.19.0, follow docs/engdocs/activity-cutover.md. Keep the database and daily text files together for backup and restore. Automatic removal is off by default.

## 0.5.0 - 2026-12-18

### Added

- Run a cron job on demand with bl cron run (d739262)

  bl cron run JOB queues one occurrence of a configured job now and returns its id, scheduledAt and status. The job's next scheduled run stays the same. The occurrence appears in bl cron history as JOB/run-<ms> and follows the job's overlap and retry policies, so a busy job with overlap skip reports skipped.

  - **Adoption (optional):** Update the lake's Cron extension. Existing CLI binaries work unchanged.

- Put work out of focus with bl work icebox (d26263f)

  bl work icebox ID hides a task, or a group and its current tasks and groups, without changing lifecycle, readiness, assignments or links, and --thaw restores them. bl work list, tree and graph leave iced work out unless you pass --include-iced, and task and group JSON has an iced boolean.

  - **Adoption (optional):** Update the lake’s Work extension. Existing CLI binaries work unchanged.

- See external Codex API estimates in bl agent activity (c8dfb70)

  Peek and targeted list return estimatedCost separately from reported usage and cost. It updates at Stop, with a final catch-up at SessionEnd. Only the lake's Agents extension needs updating; existing CLI binaries and native hooks work unchanged.

- Read and join short conversations with bl chat (aa23dfc)

  Lakes with Chat support open, list, read, say and close. With Batteries, bl await --query chat-updated can wait for one new post or closure.

- Require and filter Work repositories with --repo (64f876d)

  In a lake that configures Work repositories, bl work create needs one or more --repo keys for every task, and bl work update --repo replaces a task's set, closed tasks included. bl work list, tree and graph accept repeated --repo and match any of the keys. bl about work lists the configured keys. Lakes without the configuration don't offer --repo.

  - **Adoption (optional):** The option comes from the lake's Work extension, so it needs the runtime release that adds Work repositories rather than a new CLI. See the Work README for turning repositories on.

- Discover Promise extension operations in bl (6bc0b30)

  Operations declared with @botlake/core/promise can derive arguments, help and schemas from Standard JSON Schema. They support both unary results and streams, alongside native and legacy operations. Native and Promise operations derive arguments for supported scalar fields and scalar arrays with distinct flag spellings. Derived arrays take one JSON argument, preserving the difference between [] and omission. Only the final positional can be optional or an array. Unsupported shapes fail registration; Promise authors can declare the command explicitly, and either API can use cli: false for JSON-only input.

- Stream native operation output in bl (08798b9)

  Native operations can declare a stream. bl prints each JSON item as it arrives; schema discovery describes individual items.

- Discover native unary operations in bl (1c66fd4)

  When a lake selects a native operation, bl uses its declared input schema for arguments, help and schema discovery. JSON-only operations remain callable with --input and are hidden from help.

### Changed

- Graph validation diagnostics use Effect Schema (4b238d8)

  Invalid graph inputs, such as a whitespace-only node title, have new diagnostic text. Error codes and structured details are unchanged.

- Show node add in the bl usage example for --stdin (10fcd72)

  The usage example for --stdin and :stdin now pipes a title into bl node add, because Batteries no longer has a note command.

### Fixed

- Allow lake configuration wrappers to delegate native activation (5ff2e95)

  botlake lake start accepts a lake.ts wrapper that spreads a selected extension and delegates to its original activate(ctx) once. Startup rejects duplicate delegation and requires entries that are selections rather than definitions. When a dependency resolves to a different installed copy, the error names the consumer and both copies where their paths are known.

- Prevent accidental stops against the default supervisor (546096d)

  botlake rejects misnamed home variables such as BOTLAKE_HOME and tells you to use BL_HOME. Before stopping or restarting, it refuses a mismatch between the selected home and the home reported in status. An operator who has verified the target can pass --allow-default-home for a supervisor too old to report its home, or for the OS account’s default supervisor from a managed run. The flag never overrides a reported mismatch. botlake status adds the canonical serving home to its protocol-v1 result.

- Report lake shutdown to open stream handlers (65ec724)

  When a lake stops or restarts, its open native stream handlers see shutdown rather than caller disconnect. The caller still receives a single error with uncertain delivery, and no call is replayed.

- Honor streaming operation deadlines (08798b9)

  A connected caller gets the deadline error even when a stream is stuck producing its next item. Items already delivered are preserved, and the caller does not wait for cleanup.

- Notify the starter when a managed agent run fails (08ca2b9)

  Lakes with Mail–Agents send failure notices to the registered starter through bl mail, with the substatus and a link to the served task when present. Provider diagnostics stay in bl agent show --show-error. When Claude exits without its JSON envelope, the diagnostic includes any observed exit code and available stderr.

- Keep the lake's launch environment on restart (187b060)

  botlake lake restart reloads configuration without capturing the caller's environment. botlake lake start still captures the caller's environment when starting an inactive lake.

  - **Breaking:** Scripts that change the lake's launch environment on restart must now pass --replace-env. This replaces it with the caller's entire environment.
  - **Adoption (required):** Upgrade both the CLI and the running supervisor before relying on environment preservation. A new CLI with an old supervisor can clear the lake's launch environment on restart. An old CLI still sends its entire caller environment, even to a new supervisor. Compare cli\_version from botlake --version and botlakeVersion from botlake status with the release that includes this fix.

- Bound lake shutdown when work is stuck (be6a64c)

  After the runner's window for admitted requests, Core uses a three-second shutdown budget. A stuck wake, resource, or unary request no longer prevents other owners from getting cleanup. Restart fails within the shutdown bound if a unary handler ignores cancellation and remains running. The error names the abandoned operation; no replacement starts. The old runner has been reaped when the command returns. An unfinished wake remains pending for the next start.

- Report lake wake driver failures to the supervisor (1ee11fc)

  An unexpected failure in the durable wake driver exits the affected lake runner with a diagnostic. The supervisor can replace that runner and redeliver from the existing wake rows; a handler failure still records a retry without stopping the lake.

## 0.4.0 - 2026-12-09

### Added

- Shell completion from each command (b179c1d)

  botlake --completions accepts bash, zsh, fish and powershell. bl --completions accepts zsh. Both work offline.

  - **Adoption (optional):** Source the generated scripts from your shell configuration.

- Inspect and trace a running supervisor (b179c1d)

  botlake inspect prints a read-only snapshot of lake states and recent transitions, in-flight calls, buffers, process custody, dropped log lines and memory. It answers even while a lake command is waiting. The supervisor logs JSON lines on stderr, reports every unintentional lake exit and keeps the last three crashed lakes' logs in BL_HOME/lake-crashes; they used to be deleted.

  - **Adoption (optional):** Set BL\_OTLP\_ENDPOINT to a full HTTP or HTTPS traces URL before botlake start to export OpenTelemetry spans. Export is off by default.

### Changed

- Replace the Go supervisor with a Bun executable (b179c1d)

  botlake is now a compiled Bun executable with native process custody in Rust. Homebrew still builds it and bl from source, and no longer needs Go. Wire protocol 1 is unchanged, so the released bl and existing lakes keep working without a runtime or database change. In measurements of earlier builds on macOS arm64, the new supervisor used more memory than Go, simple admin commands took about 16 to 18 ms instead of 6 to 7 ms, and 99th-percentile relay latency was roughly two to four times Go's.

  - **Adoption (required):** Finish active work, upgrade with brew upgrade codethread/botlake/botlake, then restart the supervisor and start your lakes again. The upgrade alone leaves the old supervisor running; restarting it ends its managed processes.
  - **Adoption (required):** This release targets macOS on Apple silicon. Linux and Intel Macs are unverified; stay on 0.3.5 there.

- Stricter botlake command line (b179c1d)

  The command tree now owns parsing, help and usage errors. Existing commands keep their names and JSON results, apart from the changes below.

  - **Breaking:** botlake completions zsh is removed. Use botlake --completions zsh and bl --completions zsh; each script covers only its own command.
  - **Breaking:** botlake bin run NAME reads flags that follow NAME as its own. Put the program's flags after --, as in botlake bin run NAME -- --help.
  - **Breaking:** The help subcommand is removed. Use --help after any command instead of botlake help COMMAND.
  - **Breaking:** Long flags need two dashes: --workspace works, -workspace does not.
  - **Breaking:** botlake, botlake lake, botlake env and botlake bin without a subcommand still print help but exit 1.
  - **Breaking:** Commands refuse an unknown BL\_ERROR\_FORMAT instead of using the default. Use plain, pretty or json. Help and --version still work.
  - **Adoption (required):** Regenerate zsh completion: write botlake --completions zsh and bl --completions zsh to separate files and source both after compinit.
  - **Adoption (required):** Add -- before program flags in scripts that call botlake bin run.

- Isolate lake start --install (b179c1d)

  An install locks only its own workspace, so other lakes can start and recover meanwhile. Up to 1 MiB of its output is kept, with any gap marked. If the supervisor cannot confirm that an install exited, it refuses to start that workspace until the supervisor is restarted.

- Protect managed processes from uncertain signals (b179c1d)

  The supervisor no longer signals a process group once it has lost track of the group's leader; it reports that stop as uncertain. A custody fault refuses new launches in that workspace only and appears as custodyFaults in botlake status, where it used to end the supervisor. lake eval says when it could not stop its process group.

  - **Breaking:** A managed process receives its input as a private read-only file, or /dev/null when empty, instead of a pipe.
  - **Breaking:** Relaunching with the same owner and key treats a missing environment variable and an empty one as different.
  - **Breaking:** Command lookup through PATH accepts only executable regular files. Environment names containing = fail the launch.

- Make supervisor exits explicit (b179c1d)

  A second termination signal ends a stuck shutdown with exit status 1. If the supervisor loses its instance lock or fails fatally, it tries to log the managed processes it leaves running and exits nonzero. A closed or stalled stderr reader no longer stops it; log lines are dropped and counted instead.

  - **Breaking:** botlake start refuses to run while BUN\_FEATURE\_FLAG\_NO\_ORPHANS is defined, even if empty.
  - **Adoption (required):** Remove BUN\_FEATURE\_FLAG\_NO\_ORPHANS from the supervisor's environment if you set it.

### Fixed

- Forward values exactly and refuse ambiguous requests (b179c1d)

  Values passed between bl and a lake keep their original bytes, so integers beyond 2^53 are no longer rounded. A request line still incomplete after ten seconds is closed instead of run. When a caller disconnects, its quiet or pending call is cancelled promptly. Redirects from a lake are not followed, and a lake that sends a plain result inside a stream now ends the response without a terminal frame.

  - **Breaking:** Protocol member names must match exactly, including case, in requests, lake replies and bin plans. Repeated members and malformed UTF-8 are refused in wire messages. The released botlake and bl already comply; check only hand-written clients.
  - **Breaking:** The supervisor holds at most 1,024 open calls across all lakes and refuses more with an error.

- Contain lakes that hang, crash or fail to start (b179c1d)

  A runner that hangs after stopping is killed after two seconds instead of holding its database lease. A runner that breaks off its stop is killed and reaped. A lake whose process exits during startup is never published, and calls stop reaching an exited lake sooner. Starting a lake during shutdown fails with supervisor is stopping. Workspace paths that differ only in case now select one lake on a case-insensitive filesystem.

## 0.3.5 - 2026-12-08

### Security

- Update bl to serde\_json 1.0.157 (d4566ce)

  Addresses RUSTSEC-2026-0649, RUSTSEC-2026-0650, and RUSTSEC-2026-0659 in the JSON library used by bl. The supervisor and wire protocol are unchanged.

  - **Adoption (optional):** Upgrade with brew upgrade codethread/botlake/botlake. The next bl invocation uses the patched client; no supervisor restart or lake dependency change is required.

## 0.3.4 - 2026-12-04

### Changed

- Reduce bl startup time with a native Rust client (faa9f9a)

  The Rust bl client keeps the existing flags, workspace routing, terminal help and JSON/NDJSON output. The Go supervisor and its wire protocol are unchanged. On an Apple M4, median end-to-end latency for bl node list --limit 1 fell from 4.74 ms to 3.02 ms across twelve running lakes.

  - **Adoption (optional):** Upgrade with brew upgrade codethread/botlake/botlake. The next bl invocation uses the new client; no supervisor restart or lake dependency change is required to use it. Rust is a build-only dependency.

## 0.3.3 - 2026-11-19

### Added

- Edit the running supervisor's environment (5776de0)

  Use botlake env add NAME=VALUE to add or replace a variable, and botlake env remove NAME to unset it. New processes that inherit the supervisor environment see those changes; running processes and caller-supplied environments stay unchanged. Edits last until the supervisor exits.

  - **Adoption (optional):** Upgrade both CLIs through Homebrew. The commands become available after a one-time, explicit restart into this release. Installing the release does not restart the supervisor.

## 0.3.2 - 2026-11-13

### Fixed

- Omit empty lake process lists from status (f812606)

  botlake status includes a lake in activeProcesses only when it has nonterminal supervisor-owned processes. Nonempty lists, including custody retained for stopped lakes, are unchanged. With no active custody records, activeProcesses is an empty object.

  - **Adoption (optional):** Upgrade both CLIs and explicitly restart the supervisor after active work finishes to receive the quieter status output. Installing the release does not restart a running supervisor.

## 0.3.1 - 2026-11-13

### Added

- Report the core-owned lake wire version per lake (58c91a6)

  Each published lake reports lakeWireVersion beside coreVersion in status members, lake list, selected-lake status and lifecycle acknowledgements. The value comes from the validated runner handshake, not lake configuration. Top-level protocolVersion still describes CLI-supervisor requests. Startup wire mismatches report supervisor and lake versions before extension activation.

  - **Adoption (optional):** Upgrade both CLIs and explicitly restart the supervisor after active work finishes to see members\[\].lakeWireVersion. Runtime 0.4.0 independently removes minimumCore from lake configuration; remove that field before upgrading the runtime. Core requirements belong in package dependencies and extension peer dependencies.

## 0.3.0 - 2026-11-13

### Changed

- Report Core versions per lake in status (aca09fd)

  Each published lake member carries its own loaded coreVersion, including in lake list and lifecycle acknowledgements. botlake status reports botlakeVersion for the running Go supervisor instead of supervisorVersion, and no longer samples one lake for a top-level coreVersion.

  - **Breaking:** botlake status replaces supervisorVersion with botlakeVersion and removes its top-level coreVersion. Read members\[\].coreVersion for each lake instead.
  - **Adoption (required):** Update status consumers to read botlakeVersion and members\[\].coreVersion. Upgrade the CLI, then explicitly restart the supervisor after active work finishes and start your lakes again; the running supervisor retains its previous status schema until replaced.

## 0.2.0 - 2026-11-13

### Added

- First tagged Go CLI release (192c363)

  Install botlake and bl together through the codethread/botlake Homebrew tap. botlake manages the Go supervisor and lake lifecycle; bl routes structured operations to each lake's Bun runtime. Lake startup and JavaScript evaluation use the selected workspace's installed Core. The formula supports an explicitly started Homebrew service; installation does not start the supervisor or select extensions.

  - **Adoption (optional):** Tap https://github.com/codethread/botlake as codethread/botlake, then install codethread/botlake/botlake. Finish active work before explicitly restarting an existing supervisor; start its lakes again after replacement. Core and extensions remain lake-local dependencies.

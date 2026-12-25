# Botlake runtime changelog

This history covers the npm runtime packages. The [CLI changelog](cli/CHANGELOG.md) is separate.

## Unreleased

### Breaking

Removed Work, Work Agents, Work Auto Bot and Workflow, including the `work`, `gate`, `work-agent` and `workflow` operations and the corresponding ct-config exports. Remove those extensions from your lake selection before upgrading, or stay on 0.21.0 if you still need them. Existing records are left in place.

**An existing lake may refuse to start** with `Unknown persisted wake handler: work/gate-evaluate` or `work-agents/check`. An open gate, or a task claimed by a native agent session that is still open, leaves a timer that only the removed extensions can handle. Either start with a new database, or prepare on 0.21.0 first: clear or dismiss every open gate, end those sessions, then stop the lake and upgrade. If you have already upgraded, return to 0.21.0 to do this. Nothing is lost.

Agents reads repository attribution only from the run context.

Agents also removes `--policy` and the `AssignmentRun`, `resolveAssignmentRun` and `readAgentLiveness` exports and the `guardAutomaticContinuation`, `recoverLaunch`, `resumeAutomatically` and `sessionAvailable` methods; call `resume` instead of `resumeAutomatically`. Identity removes `identityRetentionRequested`. Replaying a pre-upgrade `agent start --request-id` fails without launching another run; stored runs remain readable, resumable and retryable under the normal custody rules.

## 0.21.0

**Breaking: the runtime no longer ships `@botlake/extension-lease`.** Previously published versions remain on npm. Before upgrading, stop new claims, use `bl lease list` to find holders and have them finish and release their slots. Remove the `leases(...)` registration, its import and the package dependency, then restart the lake. Only then switch scripts from `bl lease` to a separate resource manager such as Qlock.

Existing `lease_claims` and `lease_history` rows stay in SQLite. Without the extension, Botlake neither enforces those claims nor transfers them to another manager.

## 0.20.0

Core can tell whether the host slept while work ran. `awake(clock, work)`, from `@botlake/core` as an Effect and from `@botlake/core/promise` taking a callback, runs work once. A failure becomes `SleptThrough` (`sleptMs`, `cause`) only when kernel clocks prove the host slept during it. Otherwise the failure is unchanged. Pass `ctx.clock`. On hosts or clocks that cannot observe sleep, it fails with `SuspensionUnsupported` without running the work. macOS is supported; Linux is not yet. `ManualClock.suspend(ms)` simulates a sleep in tests. `Clock` gains an optional member, so existing clocks still compile. See [ADR 15](docs/engdocs/adr/0015-host-sleep-evidence.md).

[Cron](extensions/cron/README.md) records an occurrence whose action fails across host sleep as `slept` instead of `failed`, with no retry, whatever its retry policy. Use this version or later to read `bl cron history`: earlier versions reject `slept` rows.

## 0.19.1

Use 0.19.1 or later for the [stopped Activity migration](docs/engdocs/activity-cutover.md). It retires legacy expiry jobs that prevented startup and restores task, seat and repository filters from surviving graph records. Lakes already converted with 0.19.0 need a separate check before relying on historical filters.

## 0.19.0

[Agents](extensions/agents/README.md#run-activity) stores Activity text separately from daily measurements and exposes bounded incident reads, text search, redaction, totals and store status. Await the Promise from `readActivity` outside graph transactions. The old excerpt schema requires a stopped, verified migration. Follow the [cutover guide](docs/engdocs/activity-cutover.md) before upgrading. Physical removal is off by default.

The [native-session protocol](packages/native-session/README.md#activity-capture-v1) adds versioned Activity observations. With a compatible lake, the identity plugins send bounded tool inputs, offered results and visible messages. Without a valid acknowledgement they retry once without nonempty text. Older lakes still receive the original excerpts. The supervisor and Core raise their inbound request limit to 16 MiB of encoded data. Response limits are unchanged.

## 0.18.0

`bl cron run JOB` queues one occurrence of a configured [Cron](extensions/cron/README.md) job immediately, without moving its schedule. It records a `JOB/run-<ms>` occurrence in `bl cron history` and follows the job's overlap and retry policies. Code that uses `Cron` gains `run({ job })`.

## 0.17.0

Work has an [Icebox](extensions/work/README.md#icebox). `bl work icebox ID` hides a task, or a group and its current tasks and groups, and `--thaw` restores them. `list`, `tree` and `graph` now leave iced work out unless `--include-iced` is given, and task and group JSON has an `iced` boolean. Code that uses `WorkStore` gains `icebox(id, iced)`; its `list`, `tree` and `graph` also hide iced work unless `includeIced` is set.

`@botlake/extension-ct-config` now requires `@botlake/extension-ui` 3.0.0 for Icebox. Code that creates typed `WorkSummary` values must supply `iced`. Exhaustive `WorkChange` handlers must handle `icebox`. Existing lake records need no migration.

## 0.16.0

Agents records [Standard API estimates for external Codex sessions](extensions/agents/README.md#external-codex-estimates) at Stop, with a final catch-up at SessionEnd. `bl agent activity peek` and targeted `list` return `estimatedCost` separately from reported usage and cost. No CLI or native hook update is required.

[Agents](extensions/agents/README.md#run-activity) now discards isolated external sessions that report only startup and shutdown. Their run, identity and activity IDs stay reserved. Managed runs, prior activity and referenced sessions are retained. `Graph.burn(ids, { snapshot: false })` reserves IDs without saving deleted content; ordinary burns still keep full snapshots.

## 0.15.1

`@botlake/extension-ct-config` now requires `@botlake/extension-ui` 2.0.0. Lakes still select the preset's `ui` descriptor explicitly. Code that uses the UI package's Work contracts directly must replace generic notes with exploration findings and review rationale; existing notes are available as read-only history.

## 0.15.0

### Work records findings, review rationales and read-only note history

**Breaking for Work clients, prompts and workflow definitions that write or read task notes.** `--notes`, `--show-notes`, `item.notes`, `counts.noteLines` and the workflow task field `notes` are removed with no alias.

- An exploration records findings with `work create` or `work update --findings TEXT` and shows them with `work show --show-findings` (`item.findings`, `counts.findingLines`). `--findings ""` removes them. Only an exploration accepts findings, and it cannot change purpose until they are cleared.
- `work assess REVIEW VERDICT` requires `--rationale TEXT`, shown as `assessment.rationale` on the review and on its subject's `reviews`. Verdicts recorded earlier read `rationale: null`. `WorkStore.assess` takes `{ verdict, rationale }` or null.
- Notes recorded before this version are read with `work show --show-history` as `history.notes`: a task's retained text, then note nodes attached to the record, oldest first. No Work or Diary command writes or changes them and nothing migrates; generic node and edge commands are unchanged and can still add or remove note nodes.
- Work Auto Bot no longer appends an exhaustion note. The reason stays in `work-auto-bot/exhausted`, a failed Oracle admission in `work-auto-bot/error`, and the debugger is the run with request ID `work-auto-bot/TASK/oracle`.

### Generic note writers are retired

**Breaking for code that calls `Graph.note` and scripts that run `bl node note`.** `@botlake/core` removes `Graph.note`, and `@botlake/extension-batteries` removes `node note`. `noteAttributes` and `noteRelations` stay exported as the stored note format, which Core still keeps immutable. Diary and Chat write their own records in that format, so existing notes, diary entries and chat messages read unchanged and nothing migrates.

## 0.14.0

### Resource leases

Select [`@botlake/extension-lease`](extensions/lease/README.md) with Identity to declare named resources and their slot counts. `bl lease` claims slots, checks fencing tokens, and releases claims when their native sessions end.

[Identity](extensions/identity/README.md) now emits `identitySessionEnded` in the transaction that closes a session. Lease uses this event to free the holder’s slots before the close returns.

### Keep seats out of the catalog list

An Agents alias candidate accepts [`unlisted: true`](extensions/agents/README.md#catalog-and-routing), which hides the alias from the `bl agent catalog` list unless you pass `--all`. It still resolves by name.

### Chat explains wait results

The [Chat](extensions/ct-config/README.md#chat) primer and README no longer tell participants to stop on a wait timeout, and the primer no longer suggests a 180-second wait. They explain what `satisfied`, `timeout` and closure mean, and leave wait length and stopping to the meeting or task brief.

## 0.13.0

### Short shared conversations

Select [Chat from ct-config](extensions/ct-config/README.md#chat) to let people and agents post to one ordered transcript. With Batteries, participants can wait for a new message or room closure.

## 0.12.0

### Work tasks can name their repositories

`work({ repos })` and the preset's `configureWork({ repos, probes })` give a lake a fixed list of repository keys. Every task in that lake then names one or more of them: `bl work create` and `workStore(ctx).create` require `repos` for tasks of every purpose, `update` replaces the set on open or closed tasks, and `list`, `tree` and `graph` filter on any of the given keys. Groups show the union of their tasks' keys. See [Repositories](extensions/work/README.md#repositories).

**Upgrade:** lakes without `repos` are unchanged, and so is the preset's `work`. Before you configure the list, update everything that creates tasks, including Workflow definitions, to pass keys and let pending Workflow publications finish. Then attribute every existing task offline. A lake whose tasks lack valid keys refuses to start; Work doesn't fill them in. Move all `@botlake/*` runtime pins together.

## 0.11.3

`@botlake/extension-ct-config` now depends on `@botlake/extension-ui` 1.1.0. When no dashboard origin is configured, `show-url` prefers a healthy Tailscale Serve HTTPS link and falls back to the local dashboard.

## 0.11.2

`@botlake/extension-ct-config` now depends on `@botlake/extension-ui` 1.0.0. Lakes still select the preset's `ui` descriptor explicitly. Code that uses the UI package's Work contracts directly must handle discriminated task shapes and include progress in Work snapshots.

## 0.11.1

The `@botlake/core` startup prompt now asks agents to read `bl help OP` and `bl prime OP` together before choosing their first command for each operation.

The `@botlake/extension-ct-config` preset's unmanaged and alias system prompts now tell agents to write scratch made outside a worktree to `/tmp/agents/<your Botlake identity>/`, and to record findings worth keeping in their Botlake task notes.

## 0.11.0

The Astra seat in `@botlake/extension-ct-config` now selects `openai-codex/gpt-6.3-astra`.

### Work tasks have a purpose

**Breaking for anything that creates tasks or reads task fields.** Every new task is an `exploration`, `implementation` or `review`. Implementations record their delivery and acceptance, reviews record a subject and verdict, and tasks and groups carry named resources such as a worktree or PR. See [Purposes](extensions/work/README.md#purposes).

**Upgrade:** existing records migrate in place when the updated lake first starts, in one transaction that only adds missing facts. Old tasks become purpose `not-recorded` and keep their criteria, notes, assignments and history. Nothing is guessed from closure, prose or the first assignee. Move all `@botlake/*` runtime pins together, and update Work clients such as Botlake UI before relying on them.

- **Creating tasks:** pass `--purpose` (JSON `purpose`); reviews also need `--subject`. `--criterion` is accepted only for implementations. Groups are unchanged.
- **Attribution:** creating a task or group now requires `--by` or a caller identity, as closing already did.
- **Reading tasks:** `acceptanceCriteria` is present only on implementations and unclassified tasks. Explorations and reviews show criteria kept from an earlier purpose as `historicalCriteria`.
- **`work show`:** adds `created`, `resources`, `reviews`, `participants` and, for a review, `subject`. Follow the top-level `nextOffset` for paged collections. List rows add `purpose`.
- **Closing reviews:** record a verdict with `work assess` before `work close` or `workflow complete`. All three verdicts permit closure. Implementation acceptance stays separate.
- **Workflow authors:** add `purpose` to the `meta` of every state with `commands`, and `subject` to reviews. For unfinished runs, keep the existing version and set these fields in static state metadata so pending publications can recover without rerunning renderers. Command events now include `task`, the completed visit's task ID.
- **TypeScript:** `Task` is a union on `purpose`, and `workStore(ctx).create` requires `purpose` and `by`.

New commands: `work resource`, `work deliver`, `work decide` and `work assess`. `work create --dependent ID` makes existing work wait for the new item.

## 0.10.0

Both Core author APIs add durable wakes, lake-owned background work and callbacks, and peer and process access on `lake`. Wakes schedule inside the same transaction as domain changes and survive restart. Both APIs reject invalid payloads at schedule time, and a persisted payload that no longer parses, or whose parser throws any value, is a terminal failure that is never retried. At shutdown, background Effects are interrupted. Callbacks are told to stop through `host.signal` and are waited for within the shutdown budget; an outcome that arrives after the stop is refused and reported. A `Runtime` given both `botlakeSocket` and a `peers` or `processes` client uses the client for that capability in every API.

Selected extensions can share typed, lake-local services through `lake.requires`. Providers can explicitly project Effect methods and streams for Promise callers; callbacks and iterators stay in the caller's scope. Existing callers can use `.instance(ctx)` on a migrated provider's selection, and existing `lake.ts` spread wrappers can delegate its activation once.

Mail–Identity no longer searches the graph once for every sender and recipient when a lake starts. It reads identities and existing links once and writes only where a message differs, so startup with a large mailbox is much less likely to exceed its time budget.

## 0.9.0

`@botlake/core/promise` adds a small extension API with synchronous or asynchronous Standard Schema validators, plain or Promise handlers, and `AsyncIterable` streams. Promise, native and legacy extensions can run in the same lake. Promise calls share native deadline handling and bounded cleanup; validation retains issue paths and CLI metadata can be derived from Standard JSON Schema. Both APIs derive CLI metadata from fixed-field objects with supported scalars or scalar arrays and distinct flag spellings. Derived arrays take one JSON argument, so `[]` and omission remain distinct. Only the final positional can be optional or an array. Unsupported shapes fail registration; Promise authors can supply an explicit CLI Command, and either API can use `cli: false`.

Standalone and pooled lakes dispatch wire-v1 operations through the same invocation runtime. In a pool, separate connections can reuse the same caller request ID without sharing results or cancellation.

Native operations and subcommands can declare `stream: true` and return an Effect `Stream`. Core validates and encodes each item on demand. The deadline covers the whole call, and native finalizers can read the first cancellation reason through `Call.reason`. A legacy streaming `Runtime.invoke` caller now receives its deadline fault without waiting for a producer stuck in `next()`; Core bounds and reports the outstanding cleanup separately.

Lakes that select Mail–Agents notify the registered identity that started a managed run when it settles as failed. The notice includes the substatus and links to the served task when present. Provider diagnostics stay in `bl agent show RUN_ID --show-error`. Claude runs that exit without their JSON envelope now report whether an exit code was observed and include available stderr.

Core closes admission and revokes all owners before waiting for shutdown. A stuck wake, startup action, or resource no longer prevents later owners from getting cleanup. Core waits up to two seconds for wake deliveries, startup work, and admitted unary handlers, and stops waiting for cleanup after three seconds total. Shutdown errors name abandoned work; an unfinished wake keeps its persisted retry time and can run the next time the lake starts. Restart fails within the shutdown bound if a unary handler ignores cancellation and remains running. The error names the abandoned operation; no replacement starts. The old runner has been reaped when the command returns, so you can start the lake again after correcting the handler.

`@botlake/core` exports `Tx`, `ReadTx`, and `NativeEventDefinition`. The root `defineEvent` accepts Effect Schema codecs as well as existing Zod schemas; the existing Zod `EventDefinition` type is unchanged.

Native extensions register unary operations with `lake.op` and `lake.commands`. Effect Schema decodes JSON input and encodes the validated result. Handlers receive request facts through the `Call` parameter. CLI-visible operations derive argv, help and schema from the same declarations; `cli: false` keeps an operation JSON-only. Existing raw operations, Standard Schema validators and legacy streams still work.

Native extension handles can read without taking a SQLite write lock, write under their own authority, and join a caller's synchronous transaction. A guard's `Fault` is catchable in Effect code after rollback. Native transactional hooks write as the subscriber, not the emitter. A hook refusal rolls back the enclosing transaction even if the emitter catches it. Native and legacy after-commit listeners share ordered delivery. A legacy transactional hook that returns a Promise now fails with code `transaction` instead of `event`.

Core adds `defineExtension` for scoped native registrars. Select them alongside existing extensions in `createLake`; import alone starts nothing. Startup validates prerequisites before activation, and both failed startup and shutdown finalize acquired resources in reverse dependency order.

Core records wake handler failures in `Runtime.errors` with the wake key, generation, handler and attempt, retaining the original error as the cause. An unexpected scheduler failure revokes runtime admission and reports the failure to its host instead of leaving a ready runtime that cannot deliver wakes. Existing wake rows, retry times and history still work without a database migration.

A `ctx.scheduler.tick()` call made while a wake handler is starting now requests another pass instead of dispatching recursively. The nested call returns before newly due handlers run. The outer tick still enters those handlers and arms the next deadline before returning.

Core's peer and custody clients share one Unix socket transport. Returning from a peer watch closes a pending socket read, and caller cancellation also closes an idle watch. Malformed replies and failed connections produce transport faults; a request is never replayed after a transport failure.

References retries failed stale-marking writes at the reconnect interval. Until a write succeeds, the source remains offline with a `reference-invalidation` error in its status; retained references may still show their previous status.

`@botlake/core` exports native Effect Schema codecs under `schemas` for JSON values, attributes, predicates, named queries, nodes and graph batches. Use `{ onExcessProperty: "error" }` to reject extra JSON properties. For non-JSON objects, native strict structs ignore inherited extras and reject enumerable symbol keys; existing Graph inputs keep the opposite policy for structs. Existing Zod schema exports stay composable under their original names. Existing graph databases open without a data migration.

`Schema.toJsonSchemaDocument` describes the canonical JSON codec returned by `Schema.toCodecJson`, not the raw Effect codec or the existing Zod document. For example, the canonical batch codec treats `burn: null` as omitted, while the raw batch codec and `graph.batch` reject it.

Graph validation now throws Effect’s `SchemaError` instead of `ZodError`, so diagnostic text differs. Wire error codes and details, the public Zod schemas, and domain `Fault`s are unchanged. Direct Graph callers that catch `ZodError` should catch `SchemaError` for invalid Graph input; CLI and peer callers should check the error code rather than the message.

A failed tool call's `tool-ended` activity now holds the end of what it returned, up to 2048 characters, instead of repeating the command. Claude records the hook's error text, Pi the text of the tool result, and Codex the command's output read from its session transcript. Codex shell calls that exit non-zero are now recorded as `failed`; Codex's hook reports them as successes. A transcript line over 512 KB is not found, so that call stays `completed`. Completed calls are unchanged. `activityExcerpt` in `@botlake/native-session` takes an optional `"tail"` argument to keep the end rather than the start.

## 0.8.0

Work tasks can record `complexity` (low, medium, high), `scale` (small, medium, large) and `precedent` (files to copy). Set them with `--complexity`, `--scale` and a repeatable `--precedent` on `bl work create` and `update`; `--no-precedent` records that nothing exists to copy and `update --clear FIELD` returns a field to unassessed. `bl work list` filters by `--complexity` and `--scale`, including closed work. Precedent paths must not start with `-` and can be absolute for a file in another repo. Unset fields are omitted from list and tree output, which show precedent only as `precedentCount` (0 when none were found); `bl work show` has the paths. Existing tasks read as unset with no stored change. See [the Work README](extensions/work/README.md).

## 0.7.7 — Run usage and cost

`bl agent activity peek RUN_ID` now shows what a managed Claude or Codex run spent, in `latestUsage`. Claude reports tokens and USD cost; Codex reports tokens, and its cost stays null. A resumed run shows only its own spend. The first resume of a session that predates this version includes the session's earlier spend. See [usage and cost](extensions/agents/README.md#usage-and-cost). Custom providers can return an optional `usage` from `finish()`.

The `ct-config` preset now depends on `@botlake/extension-ui` 0.1.5.

The `@botlake/*` packages are now published from GitHub Actions and carry npm provenance, which links each version to its source commit.

## 0.7.6 — Work Auto Bot preset and focused operation primers

`@botlake/extension-ct-config` now exports a configured `workAutoBot` descriptor and supplies `@botlake/extension-work-auto-bot` as a dependency. Importing the preset still activates nothing. To adopt auto-run, update the matching runtime packages and make one explicit selection:

- **Already select Work Auto Bot with the preset's `agents` and `work`:** replace the local selection with `workAutoBot` from `@botlake/extension-ct-config` in the lake's extension array. Remove the old factory call or wrapper; selecting both is an error. Drop the direct `@botlake/extension-work-auto-bot` dependency if nothing still imports it, and refresh the lockfile.
- **Do not select Work Auto Bot yet:** add the preset's `workAutoBot` alongside its exact `agents` and `work` descriptors if you want auto-run; no separate package install is needed. Otherwise leave it unselected. Only AFK tasks explicitly opted in with a seat are eligible.
- **Use custom Agents or Work bindings** (for example, Hub or Botlake UI): keep the overrides. To use auto-run, select only a local `workAutoBot({ agents, work })` bound to the actual selected objects. Keep the direct dependency for that factory or any other direct imports, such as `workAutoBotAttributes`.

The preset's `work` now includes the `delay` gate probe, previously configured only in the Botlake lake. Custom `configureWork({ probes })` calls keep their own probe list and can include the exported `delayProbe` explicitly.

Every extension's `bl prime OP` is now a short runbook for agents doing the work. Planning detail, relationship semantics and maintenance guidance moved to `bl about OP`, and several command descriptions are shorter. Commands, flags and behaviour are unchanged. If you append guidance with `priming()`, run `bl prime OP` to check that your additions still read well after the shorter author primer.

## 0.7.5 — Extension versions in lake info

`botlake lake info` reports a `version` for each selected extension, read from its `package.json` (`null` when none is found). Lakes on 0.7.4 and earlier omit the field. The [mail plugin](plugins/mail/README.md) reads it to check, once per session, that the lake's Mail extension is new enough, and stays off with one explanatory line instead of retrying when it is not.

## 0.7.4 — Idle wake windows

The Mail extension adds `mail idle-window PROVIDER`, which reports how long after a completed turn new mail may wake an idle session. The default is 300 seconds; set [`idleWake`](extensions/mail/README.md#idle-wake-windows) on the `mail()` binding to change it per native provider, or to `0` to disable idle wakes. The `ct-config` preset allows 12 hours for Codex and 1 hour for Claude.

**Upgrade every lake before or with the [mail plugin](plugins/mail/README.md).** The current plugin asks each lake for its window, and a lake on 0.7.3 or earlier rejects the request with `Invalid discriminator value`, so idle sessions there are never woken. Move all `@botlake/*` runtime pins together: Mail–Agents now delivers when an agent's state changes instead of scanning every second, which needs the matching Agents and Mail versions.

## 0.7.3 — Event-driven idle mail

The Mail extension adds `mail wait`, which holds a request until new mail is ready or the wait times out. Rebuild and reinstall the [mail plugin](plugins/mail/README.md) to let idle Claude Code and Pi sessions use it instead of polling every five seconds. The updated plugin reports an outage only after repeated failures.

## 0.7.2 — Model roster updates

The `ct-config` preset adds a Claude Haiku seat and routes `grunt` through DeepSeek, then Haiku, then Luna. Astra and Sol now use GPT‑6.2.

## 0.7.1 — Fable for Oracle

The `ct-config` preset enables Claude by default and uses Claude Code's `fable` model alias. The `oracle` seat selects Fable when available and Astra otherwise. This fallback happens before launch; it does not retry failed runs.

## 0.7.0 — Work and Agent read APIs

**Breaking for readers upgrading from 0.6.x:** four operations now return summaries instead of full records by default. An omitted field does **not** mean its stored value is empty. Mutations, `work list`, `agent activity list/search`, and Mail inbox behavior are unchanged. No database migration or Go CLI upgrade is required.

### `work show ID`

- Keep reading `item`, `ready` and assignment metadata. For owned work, `counts` reports `noteLines`, `criteria`, `ancestors`, `members`, `prerequisites` and `references`; `item.parent` identifies the immediate group.
- Request `--show-description` for `item.description`, `--show-notes` for **all** `item.notes`, and `--show-criteria` for `item.acceptanceCriteria`. `--show-context` returns ancestor summaries; combine it with `--show-description` for ancestor briefs. For a gate's parameters and retry policy, use `--show-gate-config`.
- Replace **`--history` with `--show-history`**, or `history: true` with `showHistory: true` in JSON input. This expands history only, not notes or current criteria.
- `prerequisites`, `references` and `members.items` share one offset and limit (default 20 per collection; maximum 100). Pass the **top-level `nextOffset`** back as `--offset` until null, even if `members.nextOffset` is null. A reference ID still returns its source-owned summary, not local task details.

### `agent show ID`

The response is a run summary, **not a graph node**. For example, replace `jq '.attributes["agent/state"]'` with `jq '.state'`. Top-level `state` is the agent lifecycle state, not the old graph state. Read `substatus`, `settled`, `seat`, `provider`, `identity`, `sessionId`, `location` (cwd) and `attempt` directly.

- Check `resultAvailable` / `errorAvailable`; request `--show-result` / `--show-error` and read `.result` / `.error`. A settled run need not have succeeded. For the accepted prompt, launch specification or frozen settings use `--show-prompt`, `--show-launch` or `--show-settings`; read `.prompt`, `.launch` or `.settings` respectively. Launch can include stdin and environment values.
- External sessions have no managed settlement verdict. Followed runs expose `reference` and `observedState`, not the owner's result or custody. Request any expansion at `reference.workspace` using `reference.nodeId`. For raw graph attributes on an owned run, use `bl node show ID --include-archived` with Batteries selected.

### `agent activity peek ID`

`recent` and `outstandingTools` now default to five rows each, with `kind`, `tool`, `summary`, `outcome` and `truncated`. Summaries are previews of up to 160 characters. `moreRecent` and `moreOutstandingTools` distinguish a limited window from all retained matches. `stream` defaults to `id`, `eventCount` and `expiredAt`; `observedAgoMs` and `latestUsage` remain available.

For the previous level of detail (including event IDs, timestamps and native stream metadata):

```sh
bl agent activity peek RUN_ID --show-events --show-stream --limit 20
```

Increasing `--limit` alone does not expand rows. To read beyond the snapshot, page `bl agent activity list HANDLE` using `--after NEXT_CURSOR` until `nextCursor` is null.

### `agent catalog NAME`

Routing, settings and candidates remain visible, but prompt text is no longer duplicated in `settings.systemPrompt` and `candidates`. Use `--show-system-prompt` **with a seat name** and read `candidates[selectedCandidate].systemPrompt` for the selected alias candidate. A missing prompt means none was explicitly configured there; a callback is represented by `{ "dynamic": true }`, never evaluated by inspection. To see the resolved settings of an actual managed run, use `bl agent show RUN_ID --show-settings`.

### Upgrade consumers

1. Update parsers and invocations together, including validators that previously required expanded fields. For `bl --input` / `runtime.invoke`, each `--show-*` flag maps to a camelCase boolean, e.g. `showNotes`, `showEvents`, `showSystemPrompt`. Inspect the target lake with `bl help work show` or `bl help agent activity peek` when supporting mixed versions.
2. **Botlake UI:** a UI using `history: true`, raw Agent attributes, or full peek rows needs a matching migration for the work inspector, run replies and activity view. Keep those lakes pinned to 0.6.x until the UI is updated; updating the runtime does not update the UI server.
3. Update the lake's selected public Botlake runtime packages together to `0.7.0`, install and commit the lockfile, then restart **that lake** to load them. Confirm its loaded `coreVersion` with `botlake lake info --workspace PATH`. The Go supervisor does not need a restart.

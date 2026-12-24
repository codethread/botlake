# Activity retention requirements

**Status.** Accepted on 18 December 2026 as the direction for a disposable trial, ahead of implementation. The trial runs on a disposable lake and changes no live data. Trial settings are provisional. Approving this design approves neither the live cutover nor automatic removal. Each needs its own [decision](#decisions-reserved) from the user. [ADR 14](adr/0014-activity-retention.md) records the decision and why.

Three labels keep content apart. **Design direction** is the accepted architecture. It is neither built nor tested. **Trial settings** are experimental values, each subject to measurement. **Proposed interfaces** do not exist in this checkout.

**What a reviewer must be able to do.** Start from a pattern of failed calls and open one incident. Read the result that proves a run asked for help, then follow its receipt IDs into Mail and related nodes. If a day's text is missing, counts still work and searches report the gap.

## Requirements

Each demonstration is a test on a disposable lake with a simulated clock. [Failure modes](#failure-modes) lists failure outcomes.

### AC1 · Scope

**Demonstrate.** Only Activity capture can store these texts, through an internal interface with no other producer enabled. Inputs, successful results, failures, cancellations and messages from Claude, Codex and Pi are captured where supplied, before shortening for display. No public upload or arbitrary storage operation exists. Dialogue, Mail, native transcripts and backups keep their own policies.

**Design.** An internal Agents store with a namespace per producer. Plugins send what is offered, up to the capture cap.

**Limit.** "Where supplied" is narrow, as the [capture table](#capture) shows. Claude's successful result is an [unknown](#unknowns).

### AC2 · Find the pattern

**Demonstrate.** With text storage disconnected, filter and group by time, run, agent or seat, provider, tool and outcome. Preserve order, call IDs, timing where known, byte counts, clipping, token measures and reported against estimated spend. A retry is a new attempt and a repeated observation counts once. Preserve unknowns. Dashboard totals and tool plots reproduce with zero text reads.

**Design.** Rows, daily totals and the repeat key.

**Limit.** A token count is null until the worker counts it.

### AC3 · Inspect one incident

**Demonstrate.** From a failed call, page nearby events with `bl`, pair input with result or error by stream and call, and follow the retry. Include concurrent calls and an unmatched start or end. Identify the run and related records when known, with stable references for citation. Fetch a bounded excerpt, then request the rest without fetching unrelated texts. Distinguish empty, clipped at source, never captured, pending, unavailable, redacted and expired.

**Design.** `show EVENT` and the [text states](#ids-scopes-and-text-states).

**Limit.** "Clipped at source" needs the harness to say so.

### AC4 · Find evidence in text

**Demonstrate.** Today's token-phrase search, list, peek, detail and Kit evidence keep working. Test an ID, a hyphenated phrase, and a phrase split by an omission, which must not match. Scope searches by run, time and field, including successful output. Find a marker beyond character 2,048 and name its field. Preserve paging, order and source attribution. Flag incomplete searches. Missing text never becomes zero matches or evidence of disuse. A user-role message alone does not prove human authorship.

**Design.** [Search](#search). Events carry the stream's audience beside the role.

**Limit.** Default scope becomes the routine window, and a wide unscoped search takes several pages.

### AC5 · Verify recovery

**Demonstrate.** Replay three fixtures through `bl`, without opening SQLite or a transcript.

1. A command over 2,048 characters whose excerpt hid a failed node update, then a retry whose result returned a mail ID.
2. Two failed launches, then results that identify and remove a shared server process.
3. A release-age error, then a result linking an objection to mail answered 46 seconds later.

Distinguish draft from receipt, acknowledgement from decision, and decision from verified delivery, linking to Mail and related nodes. Show what stays unknown if a result is gone.

**Design.** Receipt IDs are found in result text and followed into Mail and related nodes.

**Limit.** Activity does not interpret acknowledgement or decision.

### AC6 · Redact by ID

**Demonstrate.** `bl agent activity redact EVENT...` reports an outcome per ID, and repeats are safe. Afterwards every Activity read, preview, search, export if present and refreshed UI detail shows a redacted state. This applies to recent and historical text. Measurements, aggregates and other IDs stay intact, even with identical text. No delayed event, pending write, opened detail or in-flight search exposes the text on a fresh read. An unavailable store never yields a false success. Redaction is manual and scoped.

**Design.** [Redaction](#redaction) and [stale references](#stale-references).

**Limit.** Transcripts, manual copies and freed database pages are outside it.

### AC7 · Retention

**Demonstrate.** Routine access through day seven and explicit historical queries until the detail limit. The first threshold changes default scope and moves or recompresses no bytes. Rows and references are kept for the whole detail window. At day eight and near the cutoff, reach a task's runs, calls and text from its ID alone, with no file path or prior text ID. Cover an investigation spanning days, an unfinished stream, late arrivals and missed cleanup. A slower historical read is acceptable.

**Design.** [Read-time windows](#time-windows-and-removal). Task to runs to streams to rows, all inside `world.db`.

**Limit.** Rows for 90 days add an [estimated](#estimates) 0.4 GiB.

### AC8 · Protect normal work

**Demonstrate.** With the writer busy, capture interrupted or storage down, Batteries and Mail keep working and show a gap or pending state. Recovery duplicates no call, cost or content. Compare typical and slow reads and writes against the same workload without capture, including large results and cleanup. Report latency, growth, losses and time to recovery.

**Design.** The worker and the bounded queue.

**Limit.** Text crosses main-thread memory once, bounded by the cap. This is unmeasured.

### AC9 · Physical isolation

**Demonstrate.** One operational database and one logical text store backed by daily SQLite files. The main database holds no captured Activity inputs, outputs, errors or message bodies and no index of them. Dialogue and other domains keep their own text. Node reads and writes never depend on text I/O. Yesterday's file normally stays untouched. Late arrivals and redaction by ID are supported. No caller chooses a file.

**Design.** The row's time picks the file, and the worker owns it.

**Limit.** As AC8.

### AC10 · Compression and cost

**Demonstrate.** Each entry is compressed once at capture, or kept raw when compression saves nothing. Round trips are exact for Unicode, empty and incompressible text. For a text over the capture cap, the round trip applies to the retained head and tail parts. Read one call without unpacking a day. Report original and stored sizes and measured costs, including indexes, write logs and day files.

**Design.** zstd per entry, with no dictionary or second stage.

**Limit.** Small entries compress poorly, to 59% of original on today's excerpts.

### AC11 · Durable totals

**Demonstrate.** Compact numeric history stays in the main database indefinitely. It keeps time, repository, task, run, agent or seat, harness, model and tool where known. It keeps counts by outcome including cancellations and failures, input and output sizes, durations, tokens, and reported against estimated spend. Preserve unknowns. Completed stays distinct from proven success. Totals reconcile before, across and after retirement, through retries, model changes, shared task links, mixed sources and a query spanning recent and retired data. Late token counts, gaps, redaction and replacement usage figures count exactly once. No per-tool cost is derived from run-level data.

**Design.** [Durable totals](#durable-totals).

**Limit.** Per-model usage needs the harness to report it.

### AC12 · Retirement and recovery

**Demonstrate.** Restart, repeated cleanup, late events and redaction never lose or double a total. Expired text and derived search data stop being served even if cleanup is late. Disk is reclaimed safely. Stale references have a defined result. Unknown is distinguished from expired where there is evidence. A mismatched restore never returns another event's text. A longer policy or late replay never revives expired or redacted text. Any live deletion needs a separate decision informed by measured storage.

**Design.** Read-time cutoff, removal records and text bindings.

**Limit.** The criterion asks for resumable compaction. There is no compaction step to resume, because totals are kept current, so the intent is met by construction.

## Scope

These stay out of scope.

- Dialogue, Mail, native transcripts and manual database copies keep their own policies and are untouched.
- Scheduler history. This design does not shrink the main database much. In one read of one lake, Activity tables and indexes were 58.8 MiB of a 667 MB `world.db`, and scheduler history was most of the rest.
- Importing or replaying historical transcripts.
- Subagent events.
- Automated secret detection and rewriting original logs.
- A public upload or storage operation, and archival tiers.

Record consequential decisions outside Activity if they need to outlast the detail limit.

## What the code does today

Checked against this checkout.

- Excerpts stop at 2,048 characters, and the wire rejects longer ones ([native-session](../../packages/native-session/src/index.ts)).
- Claude and Codex re-send the input as a completed call's result ([hook events](../../plugins/identity/adapters/events.ts)). Pi sends an empty string ([Pi](../../plugins/identity/pi.ts)).
- Codex results come only from the rollout's last 512 KiB, for commands, and only mark failures ([usage adapter](../../plugins/identity/adapters/usage.ts)).
- The lake stamps its own time and inserts unconditionally. There is no source timestamp and no repeat key, so a repeated delivery is a second row ([run activity](../../extensions/agents/src/activity.ts)).
- A hook makes up to three 5 s calls, 15 s at worst by the code, against a 10 s host limit. It never retries and ignores the probe's `coreVersion` ([client](../../plugins/identity/client.ts), [Claude hooks](../../plugins/identity/.claude-plugin/hooks.json)).
- A failed hook call drops the whole observation and leaves no row ([session](../../plugins/identity/session.ts)).
- One synchronous SQLite handle serves every operation ([store](../../packages/core/src/core/store.ts)). Excerpts and their FTS5 index live in `world.db`.
- Seven days after a stream ends, its events and Codex estimates are deleted. Unended streams never expire ([Agents README](../../extensions/agents/README.md#retention)).
- A run resolves only to its current invocation's stream, so earlier invocations cannot be reached by run ID.
- `world.db` copies are manual `VACUUM INTO` copies of that file alone ([cutover guide](core-cutover.md)).
- Both wire schemas reject unknown fields, so new fields need version negotiation.

As read in botlake-ui 0.21.1, three dashboard readers select the excerpt from `world.db` in SQL, in `lib/server/src/activity-tools.ts`. They are the tool plot, call detail and around-call timeline. Only the per-run inspector reads through `bl agent activity peek`.

## Design direction

Accepted for the trial. Neither built nor tested.

### Flow

The Agents extension owns rows, totals, policy and the store. The store's interface takes a namespace, so another producer could be added later. None is enabled. One Bun worker thread owns every day file, and the main thread never touches one.

1. One `world.db` transaction checks the repeat key, inserts the row as `pending` (or `none`, `empty`, `gap`) with sizes, model and a random text binding, and updates totals.
2. Text and binding go to the worker through the bounded queue.
3. The worker compresses the text, writes it with its binding and counts its excerpt tokens.
4. The main thread sets `stored` and the token count only where the row is still `pending`.

Excerpt tokens are o200k_base tokens of the same 2,048-character excerpt the dashboard counts today, the head of an input and the tail of an error. The value is null until the worker has counted it. It is a separate measure from full offered and captured bytes.

### Capture

What each harness offers today, from the plugin source:

| Text | Claude | Codex | Pi |
| --- | --- | --- | --- |
| Tool input | Offered, cut to 2,048 | Offered, cut to 2,048 | Offered, cut to 2,048 |
| Successful output | Not forwarded. A fixture suggests the hook carries it | Only in the rollout tail, commands only, discarded | Offered by the event, dropped |
| Failure | Offered, last 2,048 | From the rollout tail, last 2,048 | Offered, last 2,048 |
| Cancellation | Reported | Never reported | Reported as failed |
| User message | Offered | Offered | Offered |
| Assistant message | Last one per turn only | Last one per turn only | Every message |
| Subagent events | Skipped | Skipped | Skipped |

- Plugins send what the harness offers, up to the cap. Above it, head and tail are separate parts around the omitted byte count. `offeredBytes` and `capturedBytes` record both sizes.
- Search treats head and tail as separate documents, so no phrase matches across the cut.
- Each observation carries a random envelope ID and a plugin timestamp, reused on retry. If the call with text fails, one retry sends no text and the row becomes `gap` with reason `transport`. A retry of a committed call matches by key and is ignored.
- Pi runs as one long-lived process and can report "N observations not delivered" on its next successful call. Claude and Codex hooks are short-lived and send no such marker.
- Transport stays on stdin. There is no persistent spool.
- Intermediate assistant text from Claude and Codex stays uncaptured, since they offer only the last message per turn. Codex cancellations, Codex output that is not a command or falls outside the 512 KiB tail, and subagent events also stay uncaptured. An absent row proves nothing.

### IDs, scopes and text states

The event ID (`sequence`) is also its single text's ID, cited as lake plus ID, for example `activity 1001` (illustrative). The repeat key is the host call ID plus start or end, the host message ID, or the envelope ID and position, checked within the native session. Content never merges events. Reads scope by event, call, stream, run (all its streams), task (every run that served it) and time range.

Row states are `none`, `empty`, `pending`, `stored`, `redacted`, and `gap` with a reason (not offered, transport, queue full, store unavailable, interrupted, not captured before cutover). Read-time states are these three.

- `unavailable` means the store or that day cannot be opened now, or did not answer within the read wait.
- `missing` means the row says stored and no entry with a matching binding exists.
- `expired` means the event is at or past the detail limit.

`truncated` keeps its meaning, and a second flag marks a cap cut.

### Mismatched restore

**Requirement.** A restored older `world.db` never serves another event's text. An ID plus a timestamp cannot prove an entry belongs to a row.

1. The lake generates a random binding for each event with text, stored on the row and with each day-file entry.
2. Text is served only when they match. Otherwise the read refuses it and reports `missing`.
3. A write that finds a different binding under the same ID replaces the entry.
4. Restart recovery marks a `pending` row `stored` only on a matching binding.

### Stale references

**Requirement.** An ID with no row reads `unknown`. It reads `no-longer-retained` only when a removal record names it. Removal writes compact evidence, the ranges of IDs it actually deleted, in its deleting transaction. IDs without evidence stay `unknown`, including those deleted by today's cleanup. Redaction outcomes follow the same rule.

### Search

Search keeps today's phrase match over full text. The worker decompresses one search slice of in-scope rows into a temporary FTS5 table, matches, then yields to incoming events. Nothing derived is stored.

A page stops at a limit of matches, bytes or rows. It returns a cursor that is the last ID scanned, so the next page resumes after it whether or not that row matched. Each result says `complete` or lists why not. The reasons are a named day unavailable or missing, counts of gaps, redactions and expiries, and budget reached. Budget reached means ask again. Every other reason means the evidence is not there.

**Requirement.** The search slice and the capture cap are different limits. The slice bounds what one batch decompresses before the worker yields. The cap bounds one stored text. Rows stay whole, so one capped entry can fill or exceed a slice.

### Redaction

1. Mark the row `redacted` with `erase_pending`. Reads hide it at once.
2. The worker erases the entry after any queued write for that ID.
3. `erase_pending` clears once the entry is confirmed absent.

A late write cannot restore text, because `stored` applies only to a `pending` row.

### Durable totals

**Requirement.** Each daily measure changes exactly once, in the same `world.db` transaction as the row change that causes it, guarded by the row's prior state. The changes are accept (a repeat key inserts and counts nothing), `pending` to `stored` with its token count, `pending` to `gap`, the redaction mark, and usage replacement, which subtracts the old delta from its day and adds the new one to its day.

Expiry is a read rule and changes no measure. Removal settles any row still `pending` in its day inside the removal transaction, so a later completion finds nothing to change.

- **Tool totals** are kept per day, stream, model, kind, tool or role, and outcome. Kind separates input sizes (starts) from output and error sizes (ends). The measures are events, offered bytes with a known count, captured bytes, excerpt tokens with a counted count, clipped, duration with a known count, gaps and redacted. There is no cost per tool.
- **Duration** is the time between the lake receiving the start and the end. It is null when the start never arrived, and it includes delivery time.
- **Models.** Each event records the model last reported for its session, or null. Usage rows carry no model, so a usage total lists the models seen in its stream. Each end of a call counts on its own day under its model.
- **Outcomes.** Completed is the harness's reported outcome and is never relabelled as proven success. Unknown dimensions stay unknown.
- **Usage totals** are kept per day and stream, reported and estimated apart. Replacement needs the stream's previous figure. The raw cumulative total the harness reports is kept as today ([ADR 6](adr/0006-session-usage.md)) and is never summed. The latest usage row of a stream that is still open is exempt from removal, so replacement keeps working past the detail limit.
- **Attribution.** Totals key on the stream, with run, harness, seat, repository and tasks from its header. A stream linked to several tasks appears under each, marked shared, and grand totals sum over streams.
- **Invariant.** While rows exist, a day's totals equal a count over its rows. Removal leaves them unchanged.
- **After detail is gone,** day-level queries answer counts, sizes, durations, tokens and spend by day, stream, model, tool and outcome. They cannot order events within a day, pair calls or show text.

### Time, windows and removal

Days are UTC on the lake clock. An event's time, the earlier of plugin timestamp and receipt, picks its day file. The routine window sets default scope only. Reads refuse events aged at or past the detail limit, through a stored cutoff that only moves forward. Lengthening the limit slows the cutoff and shortening advances it. Nothing past it is served again.

Expiry is per event, and removal is per whole UTC day. Removal deletes a day only once that day's last instant has passed the cutoff, so the cutoff never deletes part of a day. Removal is a separate switch, off by default. When on, it removes due days oldest first.

1. One transaction settles pending rows, deletes the day's rows except the latest usage row of each open stream, writes the removal record and marks the day removed.
2. The day file is deleted.

Each step repeats safely, and a start-up sweep deletes files of removed days.

Inside the detail window, the repeat key finds the earlier row of a repeated event. A late event for a removed day is refused and counted. An old plugin sends no timestamp, so receipt time applies. A host that re-fires an old call under a new ID cannot be told from a new call.

### Cutover

A one-off move of the retained excerpts, 46,600 excerpts and 24.1 MiB on one lake when measured, with the lake stopped.

1. Copy `world.db` with `VACUUM INTO`. The text directory must not exist yet.
2. Write retained excerpts to day files with bindings. Existing clipping flags are kept, and offered size is unknown.
3. Invent no outputs. An end whose text is its re-sent input, or empty, becomes `gap` with reason `not captured before cutover`.
4. Verify every text and the per-day counts and bytes.
5. In one transaction, set states, keys and bindings, build totals, blank excerpts and drop the old index and triggers.

A failure before step 5 deletes the new directory, and everything visible before stays visible. Rollback after step 5 stops the lake, restores the copy and removes the text directory together, then reinstalls the previous version. It loses events captured after the switch. Today's automatic deletion stops at cutover. No history is replayed from native logs.

## Trial settings

Each is subject to measurement.

| Setting | Trial value |
| --- | --- |
| Capture cap | 1 MiB per text |
| Queue bound | 32 MiB and 10 s, in memory |
| Read wait | 2 s |
| Routine window | 7 days |
| Detail limit | 90 days |
| Hook budget | 4 s attempt and 3 s retry inside the 10 s host limit |
| Search slice | 256 rows or 1 MiB uncompressed. On one sample, 256 KiB cut capture p95 from 6.98 ms to 2.06 ms for a roughly 18% longer search |

## Proposed interfaces

None exists in this checkout.

- **`bl agent activity`** gains `show EVENT` (paired call, `--around`, `--offset`, `--max-bytes`), `totals` (no day files), `redact EVENT...` and a store status read that reports days present, sizes, queue depth and gap counts. Redact outcomes are `redacted`, `already-redacted`, `hidden-erase-pending`, `no-text`, `no-longer-retained` and `unknown`. New filters are `--run`, `--task`, `--since`, `--until` and `--field input|output|error|message`. Each event gains a `text` object with state, reason, field and sizes.
- **Columns** `event_key`, `model`, `text_state`, `text_reason`, `text_binding`, `offered_bytes`, `captured_bytes`, `excerpt_tokens`, `duration_ms` and `erase_pending` on events, and `seat`, `repo` and `tasks` on streams. New tables hold totals, removal records and the cutoff.
- **Day files** live at `.botlake/world.db.text/YYYY-MM-DD.db` in WAL mode, under the existing `/world.db*` ignore rule. One table, keyed by event and part (whole or head, tail), holds binding, codec, uncompressed size and body.

## Consumer behaviour

- **`bl` readers** keep their shape. `summary` is a bounded excerpt fetched from the store, the head of an input or message and the tail of an error, as today. It is empty unless the text is `stored`, and `text` says why.
- **Dashboard.** The tool plot reads `excerpt_tokens` and `truncated`, with full size named separately. Call detail and timeline fetch text through `show`. A release whose three SQL readers accept both shapes ships before cutover.
- **Kit** reads markers only from `stored` text. Any other state is unknown, never unused.
- **Version skew.** The plugin reads `coreVersion` from its existing probe before sending new fields. A new lake accepts today's shape.

## Failure modes

| Failure | Observable result |
| --- | --- |
| Queue full or worker busy past the bound | `gap` with reason. Batteries and Mail unaffected |
| Worker failed | The main thread reports the store unavailable and restarts it. Queued text becomes gaps after the bound |
| Lake stops before the row commits | Retry without text. If that fails, no evidence |
| Lake stops after row or write | On start, a matching entry makes it `stored`, else `gap` `interrupted` |
| Day file deleted | Its entries read `missing`. New text for that day creates a fresh file. Other days are unaffected |
| Day file damaged | That day reads `unavailable`. Other days are unaffected |
| Repeat delivery | Nothing inserted, counted or stored |
| Hook timeout | Retry records `gap` `transport`, or is ignored if the first committed |
| Redaction with the store down | Hidden at once. `hidden-erase-pending`. Erased on return |
| Late event for a removed day | Refused and counted |
| Policy lengthened or shortened | Cutoff slows or advances. Nothing returns |
| Removal interrupted or repeated | Sweep deletes the file. A repeat changes nothing |
| Mismatched restore | An entry whose binding differs reads `missing`. A new write replaces it. Restart recovery does not mark such a row stored |
| Expiry or removal races a completion | Expiry lets it apply once. Removal settles the row as a gap first |

## Evidence so far

The measurements read one lake read-only, kept text in memory and wrote only synthetic data.

- **Text-free dashboard.** One replay of 13,180 events from one lake, 16 December 18:48 to 18 December 03:30 UTC. The botlake-ui 0.21.1 queries matched all 182 streams without text, and a numeric projection restored all 5,870 tool-plot rows.
- **Search meaning.** Temporary FTS5 reproduced today's ordered matches for 12 phrases on the same events. A substring search found 4 of 13 matches for "minimum release age". Successful results held nine `minimum-release-age` records, and their first 2,048 characters five.
- **Main-database writes.** In one synthetic run, the main database made 845 writes (median 0.03 ms, worst 0.9 ms) while the text worker held its lock for 1.5 s.
- **Separate files.** In a separate check, an independent insert succeeded while a text file was locked, and the same-file control returned busy.
- Both isolation checks show a locking difference only. Neither measures production latency.
- **Compression.** On 46,600 excerpts from one lake over one busy week, per-entry zstd went from 24.12 to 14.22 MiB in three runs. A stored phrase index would add 14.49 MiB (one run).
- **Worker.** Yielding between batches set capture delay. [ADR 14](adr/0014-activity-retention.md#why) has the numbers and limits.

### Estimates

About 1.1 million rows and 0.4 GiB at 90 days, estimated from about 12,000 rows a day at about 390 bytes, from one lake over one busy week.

### Unknowns

Each line is an unverified assumption, followed by the check that settles it.

- A Bun worker can own SQLite and zstd under the pinned Bun 1.4.5 (one probe passed on 1.4.4), handlers can await it outside a transaction (inferred), and its fault cannot stop the lake. Check with the build spike, or fall back to a child process.
- Claude's hook carries the full result, inferred from a fixture. Check by recording real hook payloads.
- `bl` stdin has no limit below the cap. Check with a 10 MiB observation.
- Run-to-task links last the detail window. Check with day-89 discovery.
- Byte-path delay, cold reads, concurrent clients and the hook budget. Check with the cost benchmark.

## Required test evidence

Every [Failure modes](#failure-modes) row is also a required fixture. Beyond those and each requirement's demonstration:

1. **Build spike.** The worker under the pinned Bun, a 10 MiB multi-entry observation and each harness's real hook payload.
2. **Randomised totals.** Removal races each measure change, and the totals invariant holds throughout.
3. **Round trips.** Unicode, empty, incompressible and capped texts.
4. **Cost benchmark** with and without capture, with the Batteries and Mail latency bound and five-run noise written down beforehand.

## Cutover gates

1. Every requirement and the test evidence pass.
2. Trial settings are set from measurement.
3. A version-checking plugin is released.
4. The dashboard release accepting both shapes is deployed.
5. A consistent backup is taken and the rollback is rehearsed, following the [cutover guide](core-cutover.md).
6. The user approves the live cutover.

The move runs with removal off. Removal has its own later gate, measured growth then the user's approval. Design approval, cutover approval and removal activation are separate decisions.

## Decisions reserved

The user holds each of these.

1. The one-off move, which changes data on install.
2. Stopping today's deletion, so disk grows during the trial.
3. Rows for the full detail limit, an estimated 0.4 GiB.
4. Storing full tool output, which can hold secrets, with manual redaction only.
5. Final trial settings.
6. Activating automatic removal.

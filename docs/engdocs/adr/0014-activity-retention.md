# 14. Activity keeps text in daily files and totals in the main database

Status: accepted 18 December 2026 as the direction for a disposable trial, ahead of implementation. Trial settings are provisional. Live cutover and automatic removal are separate decisions and are not approved.

The [Activity retention requirements](../activity-retention.md) hold the detail, evidence and gates.

## Context

Activity captures up to 2,048 characters per text and never sends successful output. It keeps those excerpts with a full-text index in `world.db`. Seven days after a stream ends, the lake deletes its events, so a stream that never ends never expires. The lake is one process on one synchronous SQLite handle, so slow text I/O on the main thread stalls Work and Mail.

Reviewing an incident needs full inputs and results, phrase search over them, totals that outlive the text, redaction by event ID, and retention that changes without moving data.

## Decision

- **The event row is the reference.** `world.db` keeps one small row per event. It holds no captured Activity inputs, outputs, errors or message bodies and no index of them. Dialogue and other domains keep their own text. The event ID is also its text's ID.
- **Text goes to one SQLite file per UTC day,** chosen by the row's time and compressed once per entry with zstd when that is smaller.
- **One Bun worker thread owns the day files** and yields to incoming events between bounded search batches. No new Rust crate is added.
- **Overload becomes an explicit gap.** Text waits in a bounded in-memory queue, with no durable spool.
- **Daily totals change exactly once,** each in the same transaction as the row change that causes it, guarded by the row's prior state. Expiry changes no measure. Removal settles pending rows inside its own transaction.
- **Retention is read-time policy.** A routine window sets default scope. A detail limit refuses older text through a cutoff that only moves forward. Removal per whole day is a separate switch, off by default.
- **A random binding ties each entry to its row.** Text is served only when the bindings match, and otherwise reads `missing`. A write that finds a different binding replaces the entry. Restart recovery marks a row stored only on a match.
- **A stale reference reads `unknown`.** It reads `no-longer-retained` only when a removal record names it. Removal writes the ranges of IDs it deleted in its deleting transaction.
- **The search slice and the capture cap are separate limits.** The slice bounds one search batch's decompression. The cap bounds one stored text. Rows stay whole, so one capped entry can fill or exceed a slice.
- **The limits are trial settings,** listed in the [requirements](../activity-retention.md#trial-settings). Each is subject to measurement, and changing a value needs no new ADR.

## Why

Day files owned by a worker thread take all text disk I/O and locking off the thread that serves Work and Mail. Totals kept current never depend on cleanup, so removal cannot lose or double a number.

The worker choice rests on one experiment. Search ran over 5,502 real results (26,157,398 bytes). Compressed buffers were already in memory and each search used fresh temporary FTS5 tables. Times are medians with ranges.

- **Search with decompressed bytes passed to SQLite.** Bun 177 ms (175–183) and Rust 176 ms (174–181) over nine rotating runs. The difference is smaller than the spread.
- **Search with text passed as strings.** Bun 192 ms (188–197) and Rust 184 ms (182–188) over eight alternating runs, a 4.1% Rust advantage.
- **Token counting.** Over 6,163 command and failure excerpts (1,076,678 tokens, counts identical row for row), Bun took 51.8 ms (50.7–53.6) and Rust 104.2 ms (103.1–104.7) over five warm runs. The Rust timing excludes any call from JavaScript. Bun was faster on this sample.
- **Capture under load.** The worker ran four search passes while 40 synthetic 64 KiB writes arrived 10 ms apart. Each capture p95 is the median of five within-run p95s. It was 0.57 ms (0.42–0.64) with no search, 738 ms (707–742) when Bun never yielded, 7.04 ms (6.67–7.98) when Bun yielded after each batch and 6.47 ms (6.19–6.72) when Rust did. Yielding set the delay.
- **Batch limit.** In Bun over six rotations, 1 MiB batches gave a 733 ms (728–780) search and a 6.98 ms (6.82–7.97) capture p95. 256 KiB gave 864 ms (862–868) and 2.06 ms (1.90–2.21). 64 KiB gave 1,124 ms (1,121–1,196) and 0.75 ms (0.68–0.76).

The load test used the string path, and the byte path was never measured under load. Only synthetic writes touched the filesystem. The experiment had no cold day-file reads, no hook or wire, no end-to-end rollups and no concurrent clients, and it is one sample. Neither the slice nor the p95 is a latency guarantee. Nothing general follows about Bun or Rust.

| Rejected | Reason |
| --- | --- |
| A native Rust crate | Within the spread on the byte path, slower at token counting, and more to package |
| Day files written on the main thread | A slow write would stall Work and Mail |
| A durable spool for outages | A second copy to protect, reconcile, expire and redact |
| A stored excerpt or phrase index in `world.db` | More copies of text for redaction and expiry to reach |
| Literal substring search | Changes which incidents are found |
| Totals computed at removal | Totals would depend on cleanup and need a resumable two-step |
| Matching entries to rows by ID and timestamp | Fails to identify the row after an older `world.db` is restored |

## Consequences

- Most of the work is capture. The plugin and wire change in all three harnesses and need version negotiation, because both wire schemas reject unknown fields.
- Full tool output is stored in the lake for the first time. It can contain secrets, and redaction is manual and by ID.
- Three dashboard readers select the excerpt from `world.db` in SQL. They must accept both shapes before any lake cuts over.
- At cutover, today's per-stream deletion stops, and disk use grows until removal is approved. Rows kept for 90 days add an estimated 0.4 GiB.
- Default list and search scope becomes the routine window. Older detail needs an explicit range.
- IDs deleted before cutover read `unknown`.
- Approving this design, approving the live cutover and activating automatic removal are three separate decisions.

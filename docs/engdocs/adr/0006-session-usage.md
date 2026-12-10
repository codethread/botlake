# 6. Run cost is one session usage event per activity stream

Status: accepted 10 December 2026. Implemented in [run activity](../../../extensions/agents/src/activity.ts) and the [shared usage mapping](../../../packages/native-session/src/usage.ts).

## Context

Run activity could store usage, but only Pi reported it, once per message, so a peek showed the last message and not the run. Claude and Codex report totals in different places for managed and direct sessions. On resume, both continue counting from the session's earlier invocations.

## Decision

- **One figure per stream.** An activity stream holds one `session` usage event, and a later report replaces it. Readers take it as is; nothing sums events.
- **The harness is the only source.** Managed Claude and Codex runs use process output, recorded at settlement. Direct sessions use the totals in the native transcript, reported by plugin hooks. Pi's plugin reports its own process in both cases. Anything a harness omits is null.
- **Figures are per invocation.** For Claude and Codex, Agents keeps the raw total and stores the difference from the session's previous stream. If any figure shrank, the harness reset its count, so the new total stands alone.
- **Raw totals outlive event expiry**, because a session can be resumed after its events have gone.

## Why

Real resumed runs of Claude 2.1.336 and Codex 0.174.0 settled the sources. Claude's `total_cost_usd` and `modelUsage` cover the whole session, and its transcript repeats them. The `usage` beside them covers one invocation, so using it would mix the two. Codex's `turn.completed` matches its transcript total.

| Rejected | Reason |
| --- | --- |
| ccusage | It offers a CLI and no library API, for figures the harnesses already supply. |
| Estimating Codex cost from a price table | Prices change, and an estimate would look like a reported cost. |
| Summing message or turn events | It needs complete delivery, and hooks can be missed. |
| A flag marking each report as cumulative | Deployed lakes reject unknown fields, so a newer plugin would lose its whole observation. Agents decides by provider name instead. |

## Consequences

- Spend that was never recorded, such as a killed managed run's, is counted in the session's next report.
- A Claude fork starts from its parent's total under a new session ID, so its first run is overstated.
- The `claude` and `codex` provider names imply session totals, including for custom providers that reuse them.
- Claude's transcript totals are undocumented. If their shape changes, direct sessions lose the figure and managed runs keep it.
- Budgets, reports across runs and estimated cost are left for later.

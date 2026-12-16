# @botlake/extension-work-auto-bot

Explicit opt-in dispatch and bounded recovery of unfinished Work tasks. No Hub watchdog, separate daemon or activity-silence timer is installed. Imports activate nothing.

Configure the exact Work and Agents bindings selected in the lake, alongside their prerequisites:

```ts
import { workAutoBot } from "@botlake/extension-work-auto-bot";

import agents from "./agents.ts";
import work from "./work.ts";

export default workAutoBot({ agents, work });
```

The factory derives `requires` from those bindings. Configure an available `oracle` seat for terminal debugging; there is no fallback model.

## Opt in and pause

| Task attribute | Value |
| --- | --- |
| `work-auto-bot/auto-run` | Boolean `true` to opt in; `false` intentionally pauses automatic recovery, including Mail continuations of this lineage. |
| `work-auto-bot/seat` | Required available Agents seat/alias. |
| `work-auto-bot/cwd` | Optional absolute directory for initial admission; defaults to the owning lake workspace. |

```sh
bl node update TASK --attributes '{"work-auto-bot/auto-run":true,"work-auto-bot/seat":"worker"}'
bl node update TASK --attributes '{"work-auto-bot/auto-run":false}'
```

On startup and every second, admission atomically rechecks that the task is local, open, graph-ready, unassigned, AFK and opted in. References, groups, gates, HITL, blocked/assigned work and active writers never launch. Seats and provider flags must be enabled. [Work Agents](../work-agents/README.md), when selected, releases the exact worker assignment on confirmed settlement; without it, assignments require explicit token-fenced release.

A resumed native identity must reclaim its released assignment.

## Recovery budget

```text
Eligible task
  |
  +-- No automatic admission yet --> Admit initial worker
  |
  +-- Unsettled / cancelled / paused / blocked --> No launch
  |
  +-- Settled unfinished lineage, budget left
  |     +-- Verified session --> Resume
  |     +-- Preparation/launch failure, no session --> Fresh continuation
  |     +-- Other missing session --> Exhaust early
  |
  +-- Three continuations spent --> Exhaust
                                    |
                                    +-- One Oracle debugger admission
                                    +-- Then explicit manual recovery only
```

The initial request is `work-auto-bot/TASK`. Up to **three continuations after initial admission** are derived from Agents' existing `continues` chain, not a second counter or observation ledger. All descendants count conservatively, including Mail and manual continuations; manual intervention cannot replenish the automatic budget. Keep run history. Polling, restart and task reopening do not reset it.

Automatic recovery prefers `Agents.resumeAutomatically`, using the existing verified session, identity, frozen settings and original cwd. A changed task cwd does not relocate a retained session. Only confirmed `preparationFailed`/`launchFailed` custody **without a session** permits `Agents.recoverLaunch`: a fresh identity/session, a new run and the same continuation edge/budget. Generic `agent retry` remains restricted to unbound failures. Other missing-session failures exhaust early instead of risking another fresh worker.

Stopped-but-unsettled runs, quiet activity and external sessions without an end observation never prove recovery eligibility. Explicit cancellation or abandonment anywhere in the lineage prevents further automatic recovery. Agents' one-child/session-writer fence and atomic automatic-continuation guards arbitrate with [Mail Agents](../mail-agents/README.md); Mail cannot bypass readiness, pause, assignment or the budget. Non-auto-run lineages keep their existing Mail policy. Explicit manual `agent resume` remains available under Agents' ordinary custody protections.

## Exhaustion and errors

Exhaustion persists the reason in `work-auto-bot/exhausted`, and the `work-auto-bot-exhausted` query finds exhausted tasks. Like an exhausted gate, it is terminal for automation, not success or automatic task closure.

The one-shot Oracle serves the task from the owning lake workspace and receives the failed worker's retained cwd and run ID without relocating its session. Find the run with `bl edge list TASK --relation serves` and match `agent/request-id` to `work-auto-bot/TASK/oracle` using `bl node show RUN`. Read its result or error with `bl agent show RUN --show-result --show-error`. Oracle has no automatic continuation, including through Mail; a failed or unfinished run needs manual recovery.

Malformed settings and initial admission failures persist `work-auto-bot/error`; active writers and temporarily disabled worker seats pause all automatic admission, including Oracle escalation. A rejected continuation exhausts early into the same one-shot Oracle path. If the worker worktree is missing, the native continuation fails and the distinct Oracle diagnoses from the owning workspace. An unavailable owning workspace prevents Oracle admission and records repair/manual-recovery instructions. After fixing an initial admission error, clear it explicitly:

```sh
bl node show TASK
bl agent show RUN --show-result --show-error
bl node update TASK --attributes '{"work-auto-bot/error":null}'
bl agent resume RUN 'Re-read the task and blockers; claim the exact task and continue'
```

Clearing an error does not remove exhaustion or replenish history. Explicit fresh recovery without a resumable session uses `agent start --target TASK --seat SEAT --cwd DIR --prompt TEXT`. Manual recovery never implies that the task is satisfied.

`bun scripts/work-auto-bot-smoke.ts` verifies disposable SQLite custody/readiness, Mail arbitration, pauses/cancellations, bounded continuation, one-shot Oracle, manual recovery, worktree failures and packed CLI restart behavior without live model calls. It is retained in the blackbox suite.

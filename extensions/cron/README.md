# @botlake/extension-cron

Durable calendar/interval jobs and occurrence history. Requires the `@botlake/core` peer package; no prerequisite extensions. `cron-parser` is owned by this package, not core.

Select a local module exporting a configured Cron extension:

```ts
import { cron, defineJob } from "@botlake/extension-cron";

export default cron({
  jobs: [defineJob({ id: "tick", action: "tick", schedule: { everyMs: 60000 } })],
  actions: {
    tick: (ctx, occurrence) => {
      ctx.graph.add({ title: occurrence.id });
    },
  },
});
```

Schedules accept `everyMs` or `expression` with an IANA `timezone`. Jobs declare overlap (`skip`, `queue`, `allow`), missed-run (`skip`, `once`, `catch-up`) and retry policies. Unchanged definitions retain cadence; changes reset it. Actions receive stable occurrence IDs for deduplicating external effects under at-least-once delivery.

An occurrence whose action fails while the host sleeps ends as `slept`, with the proven sleep and the action's error in `error`. Cron uses Core's [`awake`](../../docs/engdocs/adr/0015-host-sleep-evidence.md). A `slept` occurrence is never retried; the job's next occurrence is its retry. Where the host or clock cannot observe sleep, the action still runs once. Its outcome is recorded as before, and a failure's `error` notes that sleep was unobservable.

`bl cron status` and `bl cron history` return `{ items, total, nextOffset }` pages (default 20, maximum 100); continue with `--offset nextOffset` until it is `null`. Pages are not snapshots. Status summaries are ordered by ID and contain `id`, `nextAt` and `enabled`; `--details` adds the decoded persisted `definition`, including potentially large or sensitive payloads. Disabled jobs retain their former `nextAt`, meaningful as a next fire only when enabled. History is ordered by scheduled time then ID and may be filtered with `--job`; `--details` adds result/error fields. All timestamps are Unix milliseconds.

`bl cron run JOB` queues one occurrence of a configured job now and returns `{ id, job, scheduledAt, status }` without waiting for it. Its ID is `${job.id}/run-${scheduledAt}`, and the job's `nextAt` stays the same. It follows the job's overlap and retry policies, so a busy job with `overlap: "skip"` returns `skipped`. Read the outcome with `bl cron history --job JOB --details`.

```mermaid
classDiagram
  Job "1" --> "*" Occurrence : produces
```

A job is a definition, not a run. An occurrence records one scheduled execution at `${job.id}/${scheduledAt}`; retries increment that occurrence's `attempt` rather than creating a new one.

`defineJob`, `Cron`, `nextFire`, `jobSchema`, `scheduleSchema`, job/action types and `jobJsonSchema()` are public exports. Use `bl help cron status`, `bl help cron history` and `bl help cron run` for flag details. Imports are inert. Selecting the default empty job set reconciles persisted schedules at startup: removed jobs are disabled, their wakes cancelled, and pending/running occurrences marked skipped. Select the configured module when inspecting an existing scheduled lake; status/history themselves are read-only; `run` adds an occurrence. Core's durable wake scheduler remains separate from Cron's job model.

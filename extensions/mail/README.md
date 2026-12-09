# Mail

Direct mail represented by ordinary graph nodes, attributes and edges. Explicitly select `@botlake/extension-mail`, or a local module exporting `mail()` from that package. Installation and imports are inert. Core invocation identity supplies attribution; neither Identity nor Agents is required.

## Agent API

Run `bl --identity YOUR_ID prime mail` for the agent policy and `bl help mail send` for syntax. Pass the caller identity to every operation.

```sh
bl --identity neo mail send trinity 'Review' 'Please review the patch' --urgent
bl --identity trinity mail inbox
bl --identity trinity mail read MESSAGE_ID
bl --identity trinity mail ack MESSAGE_ID
bl --identity trinity mail reply MESSAGE_ID 'Reviewed; see the task notes'
bl --identity neo mail list --from neo --ack=false
bl --identity neo mail list --to trinity --status delivered --lean=false
```

`list` is lake-wide; `inbox` selects the caller's deliverable unacknowledged mail. Filters include `from`, `to`, exact `subject`, repeatable `status`, `ack`, `urgent`, `replies-to` and `about`. Pages return `{messages, nextOffset}` with 20 summaries by default (maximum 100); use `--offset NEXT_OFFSET` with unchanged filters. `--lean=false` includes bodies and outgoing graph links. Pages observe live data in creation-time/ID order. When acknowledging while draining an inbox, restart at offset zero because acknowledged entries leave that selection.

With configured [agent delivery](../mail-agents/README.md), send/reply transparently wake a normally stopped recipient within its grace window (five minutes by default). Check the returned status: `undeliverable` means the recipient is inactive or resumption was refused. The message leaves the live inbox and is never retried automatically; inspect `reason`/`detail` and resend only if appropriate. A retained terminal record is available through read/list. Standalone Mail remains a durable mailbox without reachability checks.

Reading does not mutate state. Acknowledgement means seen, not agreement, completion or a stopped process. `ack` and `delivered --id ID` are recipient-scoped and idempotent; attribution is not authentication. List and read are not privacy boundaries.

`reply ID BODY` addresses the original sender, preserves the subject, and links the new message to its parent through `mail/replies-to`. Correlate replies by parent ID, not a special subject. Branches are possible, with one parent per reply. There is no thread entity, CC, membership or group-delivery policy.

## Idle wake windows

Automatic mail turns can cost tokens even if the provider has evicted the session's prompt cache. The default wake window is **300 seconds after the last completed turn**. A new mail, a renewed wait, or reopening a chat does not extend it. After expiry, mail stays pending: a user-started turn can still discover, read and acknowledge it.

Set the policy on the `mail()` binding selected in your lake config. Durations are nonnegative whole seconds; `0` disables automatic idle wakes for that provider. Unlisted providers use `defaultSecs`.

```ts
import { mail } from "@botlake/extension-mail";

const mailbox = mail({
  idleWake: {
    defaultSecs: 300,
    byProvider: { codex: 12 * 60 * 60, claude: 60 * 60 },
  },
});
```

Pass this same binding to `mailAgents({ agents, mail: mailbox })` if you select Mail–Agents. Restart the lake to load edits; idle adapters use the policy for new turns. Inspect the effective window with `bl mail idle-window pi`.

The key is the **native session provider** (`pi`, `claude`, `codex`, etc.), supplied by the adapter. Paseo uses the provider from the native session handle, not `paseo`, the seat name, or the model routed through Pi. These are spending limits, not guarantees of cache retention. Raw `mail wait` and [stopped-run resumption](../mail-agents/README.md) have separate semantics.

## Graph model

One node stores one message: title is the subject, with `mail/message`, `mail/from`, `mail/to`, `mail/body`, `mail/urgent` and `mail/delivery` attributes. Delivery is a discriminated union:

- `sent`: stored; no reported notification handoff.
- `delivered`: recipient plugin reported a notification handoff, with `deliveredAt`.
- `acknowledged`: recipient explicitly reported seeing the message, with `acknowledgedAt`; `deliveredAt` can remain null when read directly.
- `undeliverable`: terminal delivery refusal with `reason` and nullable diagnostic `detail`; excluded from pending queries/inbox and cannot be delivered or acknowledged.

A late delivery report preserves acknowledgement. Message content and reply relationships are changed through the Mail API. There are no mail-specific SQL tables or mirrored records.

`send --about NODE_ID` adds a `mail/about` context edge to an existing task, run or other node. It does not prove that run sent or received the message. Optional [Mail–Identity composition](../mail-identity/README.md) adds `mail/sent-by` and `mail/sent-to` links to registered identities. Routing identity strings remain usable without registration.

## Await and queries

With Batteries explicitly selected, existing `await` can observe mail:

```sh
bl --identity trinity await --query mail-pending --params '{"recipient":"trinity"}' --min-count 1 --timeout-secs 30
```

Inspect `reason`: `satisfied` permits reading the matching inbox; timeout means the condition was not met within the window. Continue waiting if required by the assignment. Acknowledge seen messages before waiting for more. Await neither reads nor acknowledges mail and cannot resume a session that has exited. Configured [Mail–Agents](../mail-agents/README.md) automatically resumes eligible stopped sessions without any extra caller operation. Mail accepted during a live run can later become undeliverable; inspect it through `read` or await `mail-undeliverable` if needed.

| Named query                                                             | Parameters  |
| ----------------------------------------------------------------------- | ----------- |
| `mail-received`, `mail-sent`                                            | `identity`  |
| `mail-pending`, `mail-urgent-pending`                                   | `recipient` |
| `mail-unacknowledged-from`                                              | `sender`    |
| `mail-acknowledged`, `mail-undeliverable`, `mail-replies`, `mail-about` | `id`        |

Queries return graph nodes, whose attributes include bodies; use lean Mail operations for concise agent output. `mail-replies` selects direct children, not recursive conversation history.

`mail wait` is the event-driven form used by the [harness adapters](../../plugins/mail/README.md): it holds until the caller has mail with status `sent`, then returns `reason` (`mail` or `timeout`) with the same lean page as `list`. It answers from stored state on entry, so mail sent before the wait is not missed, and it changes no delivery state. The budget defaults to 20 seconds; a longer `--timeout-secs` also needs a larger `bl --timeout`, because the request deadline is 30 seconds.

```sh
bl --identity trinity --timeout 130s mail wait --timeout-secs 120
```

Every committed send or delivery change also emits the after-commit `mail.changed` event with the message `id`, `from` and `to`. Follow it with `bl events stream --event mail.changed` and read the message again; the stream is live only.

[Harness adapters](../../plugins/mail/README.md) supply summary notifications. They read this package's version from `botlake lake info` and stay off in lakes older than [their minimum](../../plugins/mail/README.md#lake-requirements). Verify Mail against disposable SQLite lakes with `bun scripts/mail-graph/smoke.ts` and `bun scripts/mail-graph/lifecycle-smoke.ts`. The other scripts in `scripts/mail-graph/` need authenticated native harnesses. [Storage decision and measurements](../../docs/engdocs/adr/0002-graph-mail-storage.md).

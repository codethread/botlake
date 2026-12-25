# @botlake/extension-ct-config

Shared lake configuration: agent roster and prompts, provider flags, reference projections, priming, Chat, UI and Mail settings. Imports construct extension descriptors; nothing activates until the lake explicitly selects it.

Install this package and its public Botlake prerequisites from npm:

```sh
bun add --cwd .botlake @botlake/extension-ct-config@latest
```

Keep each selected lake module as an import of the configured descriptor:

```ts
export { agents as default } from "@botlake/extension-ct-config";
```

The configured exports are `agents`, `flags`, `references`, `priming`, `chat`, `ui`, `mail`, `mailIdentity` and `mailAgents`. Select their descriptors in your `.botlake/lake.ts` extension array, alongside Identity and any other desired extensions.

To select the UI explicitly, add its descriptor to the lake extension array:

```ts
import { ui } from "@botlake/extension-ct-config";
```

Installing or importing `@botlake/extension-ct-config` does not select the UI, start the dashboard, or start a server.

The exported `mail` sets the [idle wake window](../mail/README.md#idle-wake-windows) after a completed turn to 12 hours for Codex and 1 hour for Claude. Pi and unlisted providers use Mail’s 5-minute default.

In-session notifications come from the global [Mail plugin](../../plugins/mail/README.md). Add `mailIdentity` alongside Identity for registered identity links. Select `mailAgents` alongside the exact exported `agents`, `flags`, `references` and Identity descriptors for automatic live-agent delivery and a five-minute post-stop resumption window. Selecting Mail alone does not enable resumption. No per-turn arming is needed.

```ts
import { createLake } from "@botlake/core";
import {
  agents,
  flags,
  references,
  mail,
  mailIdentity,
  mailAgents,
} from "@botlake/extension-ct-config";
import identity from "@botlake/extension-identity";

export const lake = createLake({
  extensions: [identity, agents, flags, references, mail, mailIdentity, mailAgents],
});
```

If you use `configureAgents(...)` to replace the exported Agents binding, compose `mailAgents({ agents: yourAgents, mail, graceSecs: 300 })` from `@botlake/extension-mail-agents` instead of selecting the preset's `mailAgents` descriptor. See [Mail](../mail/README.md) and [Mail–Agents](../mail-agents/README.md) for operations and delivery semantics.

Override or add lake-local aliases without repeating the shared wiring:

```ts
import { configureAgents, roster } from "@botlake/extension-ct-config";

export default configureAgents({
  "local-worker": {
    ...roster.aliases.astra,
    parent: "codex",
    model: "gpt-6-astra",
    effort: "xhigh",
    doc: "Lake-local Astra agent through native Codex.",
  },
});
```

Overrides merge by alias name without modifying the shared roster. Spreading an alias preserves its prompt; prompts do not inherit through `parent`. Each lake retains its own flags, database and runtime state.

Built-in executables resolve through `PATH`: Codex `co`, Claude `cl`, Pi `piw`. Codex runs with `--dangerously-bypass-hook-trust` so unattended runs execute plugin hooks. Select `flags` alongside `agents`; each provider keeps its corresponding `agentFlags` gate.

## Chat

Import `{ chat }` from `@botlake/extension-ct-config` and include it in the lake’s `extensions` array. Each room is a graph node. Posting appends a note and advances the room count in one transaction. The calling identity supplies the author. Everyone in the lake can read, post and close rooms.

```sh
bl chat open "API briefing"
bl chat list
bl --identity neo chat say ROOM "Please check pagination"
bl chat read ROOM
bl chat close ROOM
```

Use Chat for short meetings and share the room ID with each participant. There are no invitations, delivery receipts or automatic agent starts.

`bl chat list` shows rooms in creation order. Continue with `--offset` set to `nextOffset` until it is `null`. `bl chat read ROOM` shows messages in posting order. Continue with `--after` set to `nextAfter` until it is `null`. Both commands default to 20 results and accept `--limit` from 1 to 100.

`bl chat say` returns only the room `id` and the posted message's `seq`. After posting, read again from the last sequence you actually read (or `0` if none), not from the receipt.

With Batteries selected, once you've read all pages, use the last returned `room.count` as `after`. For example, after reading four messages run

```sh
bl await --query chat-updated --params '{"id":"ROOM","after":4}' --min-count 1 --timeout-secs SECS
```

On `reason=satisfied`, read from the last sequence you saw and finish any remaining pages. One new post or room closure satisfies the wait, and `room.closed` ends the conversation. `reason=timeout` means the wait ended without seeing an update. It does not show the room's current state, so read again to check. Chat records posts, not who is waiting, so nobody can tell a participant stopped waiting unless they post. Chat sets no wait length or stopping rule. `SECS` is the wait in seconds: take it, and what to do on timeout, from your brief or the rules for that conversation. An agent harness may end a single command sooner than `SECS`, so set its command limit above the wait. Closing preserves history and ends posting.

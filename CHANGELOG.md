# Botlake runtime changelog

This history covers the npm runtime packages. The [CLI changelog](cli/CHANGELOG.md) is separate.

## 0.7.7 — Unreleased

### Work tasks have a purpose

**Breaking for anything that creates tasks or reads task fields.** Every new task is an `exploration`, `implementation` or `review`. Implementations record their delivery and acceptance, reviews record a subject and verdict, and tasks and groups carry named resources such as a worktree or PR. See [Purposes](extensions/work/README.md#purposes).

**Upgrade:** existing records migrate in place when the updated lake first starts, in one transaction that only adds missing facts. Old tasks become purpose `not-recorded` and keep their criteria, notes, assignments and history. Nothing is guessed from closure, prose or the first assignee. Move all `@botlake/*` runtime pins together, and update Work clients such as Botlake UI before relying on them.

- **Creating tasks:** pass `--purpose` (JSON `purpose`); reviews also need `--subject`. `--criterion` is accepted only for implementations. Groups are unchanged.
- **Attribution:** creating a task or group now requires `--by` or a caller identity, as closing already did.
- **Reading tasks:** `acceptanceCriteria` is present only on implementations and unclassified tasks. Explorations and reviews show criteria kept from an earlier purpose as `historicalCriteria`.
- **`work show`:** adds `created`, `resources`, `reviews`, `participants` and, for a review, `subject`. They share the existing `--limit`/`--offset`, so follow the top-level `nextOffset`. List rows add `purpose`.
- **Workflow authors:** add `purpose` to the `meta` of every state with `commands`, and `subject` to reviews. This does not change saved run state, so keep the definition's version if runs are unfinished. Command events now include `task`, the completed visit's task ID.
- **TypeScript:** `Task` is a union on `purpose`, and `workStore(ctx).create` requires `purpose` and `by`.

New commands: `work resource`, `work deliver`, `work decide` and `work assess`. `work create --dependent ID` makes existing work wait for the new item.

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

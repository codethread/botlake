# @botlake/identity

Native adapters for Codex, Pi and Claude, sharing `@botlake/native-session` identity/protocol and `@botlake/identity/session` reporting. This is the client plugin, not the `@botlake/extension-identity` server extension.

This harness-only package is private and is not part of the npm runtime release. Install `botlake-identity` like [Mail](../mail/README.md); Pi loads both plugins from one release tag, or `out/plugins/botlake-identity` when testing locally. Hooks require Bun, `botlake` and `bl` on `PATH`; `BL_BIN` overrides `bl`. Nothing installs into user profiles automatically.

The target workspace must select Identity, Flags and Agents. Discovery uses the Git common root's `.botlake/package.json`, or explicit `BL_WORKSPACE`. Only a new session starts a stopped lake; resuming, compacting and every later event leave it stopped. The supervisor must already be running. While the lake is stopped, sessions keep their local identity and report tracking as unavailable. Managed launches supply an invocation reference, never a fresh session ID. Direct native sessions register without process custody.

| Adapter | Identity delivery | Observations when supported by the host |
| --- | --- | --- |
| Pi | Prompt section (full-prompt fallback), shell env | Start/end, turns, tools, visible messages, one session usage figure at shutdown, model/effort |
| Codex | Session context; no hook shell-env export | Start/end, prompt/stop, tools, available user/final assistant text, model and session token usage |
| Claude | Session context; optional `CLAUDE_ENV_FILE` | Start/end, prompt/stop, tools, available user/final assistant text, model and session usage |

Pi and Claude shell injection sets `BL_ACTOR` to the native identity and supplies `BL_AGENT_SEAT`, `BL_MODEL` and `BL_EFFORT` when known. Pi refreshes these on metadata changes and does not modify the status line; use `BL_ACTOR` in your own status-line configuration to display the identity. Codex and Claude hosts without `CLAUDE_ENV_FILE` receive guidance to invoke `bl --identity IDENTITY OP`; operation-specific `--by`, assignee and subject flags retain their separate meanings.

Agents' `unmanaged.systemPrompt` supplies project context for direct sessions: Pi refreshes it before each turn, Claude/Codex at session startup. Managed runs receive their configured prompt through launch arguments instead; adapters do not add the unmanaged prompt. Project context requires a reachable lake; local identity still works when tracking is unavailable.

Missing metadata stays unknown; capabilities describe adapter support, not proof that a host emitted every event. Activity is the last observation, not liveness or task completion.

Native subagents appear only as tool calls in the caller's activity. Identified child callbacks are ignored; these adapters do not register child sessions or inspect their transcripts.

Adapters report compact [run activity](../../extensions/agents/README.md#run-activity), including native session/transcript references. A turn is the outer prompt-to-stop/agent-end cycle; internal model iterations are not separately tracked. Messages and tool inputs become bounded excerpts; full transcripts, tool results and reasoning stay with the harness. Each session reports one cumulative `session` usage figure, which the Agents extension keeps latest-wins:

- Pi sums the usage its harness supplies on assistant messages and sends the per-process total at shutdown.
- Claude and Codex hooks carry no usage, so Stop and SessionEnd read the end of `transcript_path` instead. Claude uses the last `cost-state` line (cost and tokens), an undocumented line written when the session exits, so an unresumed Claude Stop reports nothing. Codex uses the last `token_count` total (tokens only, no cost). Unrecognised or unreadable lines report nothing and never block the host.
- Inside a managed run (`BL_RUN_REFERENCE`) Claude and Codex hooks report no usage; the run's settlement does.

Database unavailability retains deterministic local identity and reports a tracking warning on stderr; it does not block native work. Without executed hooks, Botlake cannot inject context or observe unmanaged sessions. Managed output can still establish identity, labeled `agent/integration: output`. GUI support depends on that specific host executing the integration; installation alone proves nothing.

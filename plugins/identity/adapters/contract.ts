import { activityExcerpt, type ProviderName, type RunUsage } from "@botlake/native-session";

import { observedText, type ObservedSession, type SessionReport } from "../session.ts";
import type { NativeHookInput } from "./events.ts";

export interface HookEvent {
  /** Parsed native identity, activity and metadata. */
  observation: ObservedSession;
  /** Whether this event is independent of an inherited managed run. */
  unmanaged: boolean;
  /** Whether the host accepts context on this event. */
  context: boolean;
  /** Host event name used in its response protocol. */
  nativeEvent: string;
}

export interface HookAdapter {
  /** Native host whose wire protocol this adapter translates. */
  provider: ProviderName;
  /** Translate a parsed root-session hook into an observation. */
  decode(input: NativeHookInput): HookEvent;
  /** Cumulative session usage recorded in the host transcript; null when it holds none; rejects on unreadable or garbled lines. */
  sessionUsage(transcriptPath: string): Promise<RunUsage | null>;
  /** Keyed command completion in the host's bounded current tail, or null when not found. */
  toolResult?(transcriptPath: string, callId: string): Promise<HookToolResult | null>;
  /** Deliver context through the host-specific transport. */
  deliver(event: HookEvent, report: SessionReport, env: NodeJS.ProcessEnv): Promise<unknown>;
}

export interface HookToolResult {
  /** Preserve the historical failure and preview inference. */
  legacy: { failed: boolean; output: string };
  /** Vetted terminal command output; absent output is not an empty result. */
  modern: { outcome: "completed" | "failed"; output: string | undefined } | null;
}

export function contextOutput(event: HookEvent, report: SessionReport): unknown {
  return event.context
    ? {
        hookSpecificOutput: {
          hookEventName: event.nativeEvent,
          additionalContext: [report.instruction, report.systemPrompt]
            .filter((part) => part.length > 0)
            .join("\n\n"),
        },
        ...(report.error === undefined ? {} : { systemMessage: report.error }),
      }
    : {};
}

/**
 * Stop and SessionEnd attach the transcript's cumulative session figure; the later one replaces the
 * earlier. Claude writes its totals at exit only, so its Stop carries a figure just when resumed.
 * A managed run reports at settlement instead, and an unreadable transcript reports nothing.
 */
export async function withSessionUsage(
  adapter: HookAdapter,
  event: HookEvent,
  env: NodeJS.ProcessEnv,
): Promise<HookEvent> {
  const path = event.observation.sessionPath;
  const managed = !event.unmanaged && env["BL_RUN_REFERENCE"] !== undefined;
  if (managed || typeof path !== "string" || !["Stop", "SessionEnd"].includes(event.nativeEvent))
    return event;
  try {
    const usage = await adapter.sessionUsage(path);
    if (usage === null) return event;
    const activity = [
      ...event.observation.activity,
      { kind: "usage", turnId: null, usage } as const,
    ];
    return { ...event, observation: { ...event.observation, activity } };
  } catch {
    return event;
  }
}

/** Enrich a Codex PostToolUse only from the existing keyed command result. */
export async function withToolResult(adapter: HookAdapter, event: HookEvent): Promise<HookEvent> {
  const path = event.observation.sessionPath;
  const [ended] = event.observation.activity;
  if (
    adapter.toolResult === undefined ||
    event.nativeEvent !== "PostToolUse" ||
    typeof path !== "string" ||
    ended === undefined ||
    !("modern" in ended) ||
    ended.modern.kind !== "tool-ended"
  )
    return event;
  try {
    const result = await adapter.toolResult(path, ended.modern.callId);
    if (result === null) return event;
    const legacy =
      ended.legacy?.kind === "tool-ended" && result.legacy.failed
        ? {
            ...ended.legacy,
            ...activityExcerpt(result.legacy.output, "tail"),
            outcome: "failed" as const,
          }
        : ended.legacy;
    const modern =
      result.modern === null
        ? ended.modern
        : observedText({ ...ended.modern, outcome: result.modern.outcome }, result.modern.output)
            .modern;
    const activity = event.observation.activity.map((detail) =>
      detail === ended ? { legacy, modern } : detail,
    );
    return { ...event, observation: { ...event.observation, activity } };
  } catch {
    return event;
  }
}

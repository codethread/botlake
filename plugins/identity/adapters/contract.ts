import {
  activityExcerpt,
  type NativeObservation,
  type ProviderName,
  type RunActivityDetail,
  type RunUsage,
} from "@botlake/native-session";

import type { SessionReport } from "../session.ts";
import type { NativeHookInput } from "./events.ts";

export interface HookEvent {
  /** Parsed native identity, activity and metadata. */
  observation: NativeObservation;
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
  /** Outcome of a finished tool call when the host's hook payload omits it; null when not found. */
  toolResult?(
    transcriptPath: string,
    callId: string,
  ): Promise<{ failed: boolean; output: string } | null>;
  /** Deliver context through the host-specific transport. */
  deliver(event: HookEvent, report: SessionReport, env: NodeJS.ProcessEnv): Promise<unknown>;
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
    const detail: RunActivityDetail = { kind: "usage", turnId: null, usage };
    const activity = [...(event.observation.activity ?? []), detail];
    return { ...event, observation: { ...event.observation, activity } };
  } catch {
    return event;
  }
}

/**
 * A PostToolUse the host reports as completed is checked against its transcript when the adapter
 * can: a failed call becomes outcome failed with the tail of its output. A missing or unreadable
 * result leaves the event as reported.
 */
export async function withToolResult(adapter: HookAdapter, event: HookEvent): Promise<HookEvent> {
  const path = event.observation.sessionPath;
  const ended = event.observation.activity?.find(
    (detail) => detail.kind === "tool-ended" && detail.outcome === "completed",
  );
  if (
    adapter.toolResult === undefined ||
    event.nativeEvent !== "PostToolUse" ||
    typeof path !== "string" ||
    ended?.kind !== "tool-ended"
  )
    return event;
  try {
    const result = await adapter.toolResult(path, ended.callId);
    if (result === null || !result.failed) return event;
    const failed: RunActivityDetail = {
      ...ended,
      ...activityExcerpt(result.output, "tail"),
      outcome: "failed",
    };
    const activity = (event.observation.activity ?? []).map((detail) =>
      detail === ended ? failed : detail,
    );
    return { ...event, observation: { ...event.observation, activity } };
  } catch {
    return event;
  }
}

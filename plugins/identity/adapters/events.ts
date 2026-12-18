import { activityExcerpt, type NativeEvent } from "@botlake/native-session";
import { z } from "zod";

import { observedText, type ObservedDetail, type ObservedSession } from "../session.ts";

// Top-level values without a JSON representation produce undefined.
export const stringify: (value: unknown) => string | undefined = JSON.stringify;

const text = z.compile(z.string().min(1));

export const hookEventSchema = z.compile(
  z.object({
    hook_event_name: z.enum([
      "SessionStart",
      "UserPromptSubmit",
      "Stop",
      "SessionEnd",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
    ]),
    session_id: z.string().min(1),
    cwd: z.string().min(1),
    source: z.string().optional(),
    agent_id: text.optional(),
    model: z.string().min(1).optional(),
    transcript_path: z.string().nullable().optional(),
    turn_id: z.string().optional(),
    prompt_id: z.string().optional(),
    tool_name: z.string().optional(),
    tool_use_id: z.string().optional(),
    tool_input: z.unknown().optional(),
    tool_response: z.unknown().optional(),
    is_interrupt: z.boolean().optional(),
    error: z.string().optional(),
    prompt: z.string().optional(),
    last_assistant_message: z.string().nullable().optional(),
  }),
);

const events: Record<z.infer<typeof hookEventSchema>["hook_event_name"], NativeEvent> = {
  SessionStart: "session-start",
  UserPromptSubmit: "agent-start",
  Stop: "agent-end",
  SessionEnd: "session-end",
  PreToolUse: "metadata",
  PostToolUse: "metadata",
  PostToolUseFailure: "metadata",
};

const commandSchema = z.compile(z.object({ command: z.string() }));
export type NativeHookInput = z.infer<typeof hookEventSchema>;

/** Shared hook observations; each adapter retains its host's identity and delivery rules. */
export function hookObservation(
  event: NativeHookInput,
  provider: "claude" | "codex",
  result?: { output: string; sourceTruncated?: boolean },
): Omit<ObservedSession, "nativeSessionId"> {
  const turnId = event.turn_id ?? event.prompt_id;
  return {
    provider,
    cwd: event.cwd,
    event: events[event.hook_event_name],
    nativeEvent: event.hook_event_name,
    ...(event.model === undefined ? {} : { model: event.model }),
    ...(event.transcript_path === undefined ? {} : { sessionPath: event.transcript_path }),
    capabilities: ["activity", "tools", "messages", "model", "session-end"],
    activity: hookActivity(event, turnId ?? null, provider, result),
    ...(turnId === undefined ? {} : { turnId }),
  };
}

export function toolInputText(input: unknown): string | undefined {
  const command = commandSchema.safeParse(input);
  return command.success ? command.data.command : stringify(input);
}

function hookActivity(
  event: NativeHookInput,
  turnId: string | null,
  provider: "claude" | "codex",
  result: { output: string; sourceTruncated?: boolean } | undefined,
): ObservedDetail[] {
  switch (event.hook_event_name) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure": {
      const common = {
        turnId,
        callId: text.parse(event.tool_use_id),
        tool: text.parse(event.tool_name),
      };
      const input = toolInputText(event.tool_input);
      if (event.hook_event_name === "PreToolUse")
        return [
          observedText({ kind: "tool-started", ...common, ...activityExcerpt(input ?? "") }, input),
        ];
      if (event.hook_event_name === "PostToolUseFailure") {
        const legacy = {
          kind: "tool-ended",
          ...common,
          ...(event.error !== undefined && event.error.length > 0
            ? activityExcerpt(event.error, "tail")
            : activityExcerpt(input ?? "")),
          outcome: event.is_interrupt === true ? "cancelled" : "failed",
        } as const;
        return [
          {
            legacy,
            modern: observedText(
              { ...legacy, outcome: provider === "claude" ? legacy.outcome : "failed" },
              provider === "claude" ? event.error : undefined,
            ).modern,
          },
        ];
      }
      return [
        observedText(
          {
            kind: "tool-ended",
            ...common,
            ...activityExcerpt(input ?? ""),
            outcome: "completed",
          },
          result?.output,
          { sourceTruncated: result?.sourceTruncated },
        ),
      ];
    }
    case "UserPromptSubmit": {
      if (event.prompt === undefined) return [];
      const legacy = {
        kind: "message",
        role: "user",
        turnId,
        ...activityExcerpt(event.prompt),
      } as const;
      const messageId =
        provider === "claude" && event.prompt_id !== "" ? event.prompt_id : undefined;
      return [
        {
          legacy,
          modern: observedText(
            { ...legacy, ...(messageId === undefined ? {} : { messageId }) },
            event.prompt,
          ).modern,
        },
      ];
    }
    case "Stop":
      return typeof event.last_assistant_message !== "string"
        ? []
        : [
            observedText(
              {
                kind: "message",
                role: "assistant",
                turnId,
                ...activityExcerpt(event.last_assistant_message),
              },
              event.last_assistant_message,
            ),
          ];
    case "SessionStart":
    case "SessionEnd":
      return [];
  }
}

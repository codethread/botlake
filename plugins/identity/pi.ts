import {
  identityInstruction,
  activityExcerpt,
  type NativeEvent,
  type NativeObservation,
  type RunActivityDetail,
  type RunUsage,
} from "@botlake/native-session";
import * as Effect from "effect/Effect";
import { z } from "zod";

import { captureDialogue, type DialogueEvent } from "./adapters/dialogue.ts";
import { stringify, toolExcerpt } from "./adapters/events.ts";
import { reportNative, sessionEnvironment, type SessionReport } from "./session.ts";

const messageSchema = z.compile(
  z.object({
    role: z.enum(["user", "assistant"]),
    content: z.union([
      z.string(),
      z.array(z.object({ type: z.string(), text: z.string().optional() })),
    ]),
    usage: z.unknown().optional(),
  }),
);
const resultSchema = z.compile(
  z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }),
);
const tokens = z.number().int().nonnegative().optional();
const usageSchema = z.compile(
  z.object({
    input: tokens,
    output: tokens,
    cacheRead: tokens,
    cacheWrite: tokens,
    totalTokens: tokens,
    cost: z.object({ total: z.number().nonnegative() }).optional(),
  }),
);

/** Text parts of a tool result, else its JSON. */
function resultText(result: unknown): string {
  const parsed = resultSchema.safeParse(result);
  const texts = parsed.success
    ? parsed.data.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
    : [];
  return texts.length > 0 ? texts.join("\n") : (stringify(result) ?? "");
}

interface DialoguePrompt {
  sessionId: string;
  promptId: string;
  source: string | null;
}

interface PiContext {
  cwd: string;
  mode?: string;
  sessionManager: {
    getSessionId(): string;
    getSessionFile?(): string | undefined;
    getEntries(): { type: string }[];
  };
  model?: { id: string; provider?: string };
  thinkingLevel?: string;
}
interface PiEvents {
  session_start: { reason?: string };
  session_shutdown: { reason?: string };
  input: { text: string; source?: string; streamingBehavior?: "steer" | "followUp" };
  agent_start: unknown;
  agent_end: { messages?: { role: string; content?: unknown }[] };
  model_select: unknown;
  thinking_level_select: unknown;
  before_agent_start: {
    messageType?: "user" | "custom";
    systemPrompt: string;
    systemPromptOptions?: { sections: Record<string, string> };
  };
  tool_result: { toolName: string; input: Record<string, unknown>; isError: boolean };
  tool_execution_start: { toolCallId: string; toolName: string; args: unknown };
  tool_execution_end: { toolCallId: string; toolName: string; isError: boolean; result?: unknown };
  message_end: { message: unknown };
}
interface PiApi {
  getThinkingLevel?(): string;
  on<K extends keyof PiEvents>(
    event: K,
    handler: (
      event: PiEvents[K],
      ctx: PiContext,
    ) => Promise<void | { systemPrompt: string }> | void | { systemPrompt: string },
  ): void;
}

const fileTools = new Map([
  ["read", "Read"],
  ["edit", "Edit"],
  ["write", "Write"],
]);

function visibleMessageText(content: z.infer<typeof messageSchema>["content"]): string {
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: null as number | null,
    messages: 0,
  };
}

function sessionUsage(used: ReturnType<typeof emptyUsage>): RunUsage {
  return {
    scope: "session",
    inputTokens: used.input,
    outputTokens: used.output,
    cacheReadTokens: used.cacheRead,
    cacheWriteTokens: used.cacheWrite,
    totalTokens: used.total,
    cost: used.cost === null ? null : { amount: used.cost, currency: "USD" },
  };
}

export default function identityExtension(pi: PiApi): void {
  if (process.env["PI_SUBAGENT"] === "1" || process.env["PI_SUBAGENT_CHILD"] === "1") return;
  let managedSession = process.env["BL_NATIVE_SESSION_ID"];
  let turnId: string | undefined;
  let pendingPrompt: DialoguePrompt | undefined;
  let activePrompt: DialoguePrompt | undefined;
  let lastPrompt: DialoguePrompt | undefined;
  // Pi reports usage per message; one session figure for this process is sent at shutdown.
  let used = emptyUsage();
  function observation(ctx: PiContext, event: NativeEvent): NativeObservation {
    return {
      provider: "pi",
      nativeSessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      event,
      model:
        ctx.model === undefined
          ? null
          : ctx.model.provider === undefined
            ? ctx.model.id
            : `${ctx.model.provider}/${ctx.model.id}`,
      thinkingLevel: ctx.thinkingLevel ?? null,
      sessionPath: ctx.sessionManager.getSessionFile?.() ?? null,
      capabilities: ["activity", "tools", "messages", "usage", "model", "effort", "session-end"],
      ...(turnId === undefined ? {} : { turnId }),
    };
  }
  function capture(ctx: PiContext, event: DialogueEvent, candidate?: DialoguePrompt): void {
    const native = observation(ctx, "metadata");
    const prompt = candidate?.sessionId === native.nativeSessionId ? candidate : undefined;
    Effect.runSync(
      captureDialogue(
        process.env,
        {
          native: {
            ...native,
            thinkingLevel: native.thinkingLevel ?? pi.getThinkingLevel?.() ?? null,
          },
          unmanaged: managedSession !== undefined && managedSession !== native.nativeSessionId,
          promptId: prompt?.promptId ?? null,
          mode: ctx.mode ?? null,
          source: prompt?.source ?? null,
        },
        event,
      ),
    );
  }
  function local(ctx: PiContext): void {
    const input = observation(ctx, "metadata");
    for (const [key, value] of Object.entries(sessionEnvironment(input, process.env))) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  async function report(
    ctx: PiContext,
    event: NativeEvent,
    nativeEvent: string,
    activity: NativeObservation["activity"] = [],
    newSession = false,
  ): Promise<SessionReport> {
    const input = observation(ctx, event);
    if (managedSession === undefined && process.env["BL_RUN_REFERENCE"] !== undefined)
      managedSession = input.nativeSessionId;
    local(ctx);
    return reportNative({ ...input, nativeEvent, activity }, process.env, {
      unmanaged: managedSession !== undefined && managedSession !== input.nativeSessionId,
      newSession,
    });
  }
  pi.on("session_start", async ({ reason }, ctx) => {
    pendingPrompt = undefined;
    activePrompt = undefined;
    lastPrompt = undefined;
    capture(ctx, { event: "session_start", reason: reason ?? null });
    // `pi --continue` and `pi --resume` also report "startup", but with messages already present.
    const newSession =
      reason === "new" ||
      reason === "fork" ||
      (reason === "startup" &&
        !ctx.sessionManager.getEntries().some((entry) => entry.type === "message"));
    await report(ctx, "session-start", "session_start", [], newSession);
  });
  pi.on("input", (event, ctx) => {
    // This is pre-expansion input, including print/JSON. It is a submission, not a human claim.
    const prompt = {
      sessionId: ctx.sessionManager.getSessionId(),
      promptId: crypto.randomUUID(),
      source: event.source ?? null,
    };
    if (event.streamingBehavior === undefined) pendingPrompt = prompt;
    // Pi can drain several queued inputs in one run without a new before_agent_start.
    else activePrompt = undefined;
    lastPrompt = prompt;
    capture(ctx, { event: "prompt", text: event.text }, prompt);
  });
  pi.on("agent_start", async (_, ctx) => {
    turnId = crypto.randomUUID();
    await report(ctx, "agent-start", "agent_start");
  });
  pi.on("agent_end", async (event, ctx) => {
    const final = messageSchema.safeParse(
      event.messages?.findLast((message) => message.role === "assistant"),
    );
    if (final.success) {
      const text = visibleMessageText(final.data.content);
      if (text.length > 0) capture(ctx, { event: "reply", text }, activePrompt);
    }
    await report(ctx, "agent-end", "agent_end");
    turnId = undefined;
  });
  pi.on("tool_result", ({ toolName, input, isError }, ctx) => {
    const tool = fileTools.get(toolName);
    if (tool === undefined || isError) return;
    const path = input["path"];
    capture(
      ctx,
      { event: "file", tool, file_path: typeof path === "string" ? path : null },
      activePrompt,
    );
  });
  pi.on("tool_execution_start", async (event, ctx) => {
    await report(ctx, "metadata", "tool_execution_start", [
      {
        kind: "tool-started",
        turnId: turnId ?? null,
        callId: event.toolCallId,
        tool: event.toolName,
        ...toolExcerpt(event.args),
      },
    ]);
  });
  pi.on("tool_execution_end", async (event, ctx) => {
    await report(ctx, "metadata", "tool_execution_end", [
      {
        kind: "tool-ended",
        turnId: turnId ?? null,
        callId: event.toolCallId,
        tool: event.toolName,
        ...(event.isError
          ? activityExcerpt(resultText(event.result), "tail")
          : { summary: "", truncated: false }),
        outcome: event.isError ? "failed" : "completed",
      },
    ]);
  });
  pi.on("message_end", async (event, ctx) => {
    const message = messageSchema.safeParse(event.message);
    if (!message.success) return;
    const text = visibleMessageText(message.data.content);
    const details: RunActivityDetail[] =
      text.length === 0
        ? []
        : [
            {
              kind: "message",
              role: message.data.role,
              turnId: turnId ?? null,
              ...activityExcerpt(text),
            },
          ];
    const usage = usageSchema.safeParse(message.data.usage);
    if (message.data.role === "assistant" && usage.success) {
      used.input += usage.data.input ?? 0;
      used.output += usage.data.output ?? 0;
      used.cacheRead += usage.data.cacheRead ?? 0;
      used.cacheWrite += usage.data.cacheWrite ?? 0;
      used.total += usage.data.totalTokens ?? 0;
      if (usage.data.cost !== undefined) used.cost = (used.cost ?? 0) + usage.data.cost.total;
      used.messages += 1;
    }
    if (details.length > 0) await report(ctx, "metadata", "message_end", details);
  });
  pi.on("model_select", async (_, ctx) => {
    await report(ctx, "metadata", "model_select");
  });
  pi.on("thinking_level_select", async (_, ctx) => {
    await report(ctx, "metadata", "thinking_level_select");
  });
  pi.on("session_shutdown", async ({ reason }, ctx) => {
    capture(ctx, { event: "session_end", reason: reason ?? null }, lastPrompt);
    const usage = used.messages === 0 ? undefined : sessionUsage(used);
    used = emptyUsage();
    await report(
      ctx,
      "session-end",
      "session_shutdown",
      usage === undefined ? [] : [{ kind: "usage", turnId: null, usage }],
    );
  });
  pi.on("before_agent_start", async (event, ctx) => {
    // The expanded prompt isn't a separate input. Typed custom messages get no input provenance.
    activePrompt = event.messageType === "user" ? pendingPrompt : undefined;
    pendingPrompt = undefined;
    const result = await report(ctx, "metadata", "before_agent_start");
    const instruction = [identityInstruction(result.identity, true), result.systemPrompt]
      .filter((part) => part.length > 0)
      .join("\n\n");
    if (event.systemPromptOptions !== undefined) {
      event.systemPromptOptions.sections["botlake"] = instruction;
      return;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${instruction}` };
  });
}

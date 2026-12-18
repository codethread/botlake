import {
  identityInstruction,
  activityExcerpt,
  type NativeEvent,
  type NativeObservation,
  type RunUsage,
} from "@botlake/native-session";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { z } from "zod";

import { captureDialogue, type DialogueEvent } from "./adapters/dialogue.ts";
import { stringify, toolInputText } from "./adapters/events.ts";
import { nativeClient } from "./client.ts";
import {
  createNativeReporter,
  observedText,
  sessionEnvironment,
  stampActivity,
  type ObservedDetail,
  type SessionReport,
} from "./session.ts";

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
const piOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    structuredContent: Schema.optionalKey(Schema.Unknown),
    content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    details: Schema.optionalKey(Schema.Unknown),
  }),
);
const bashOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    output: Schema.String,
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
);
const displayClip = Schema.decodeUnknownOption(
  Schema.Struct({
    truncation: Schema.Struct({ truncated: Schema.Boolean }),
  }),
);
const textPart = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
  }),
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

/** The legacy error preview uses text parts or the result JSON. */
function legacyResultText(result: unknown): string {
  const parsed = resultSchema.safeParse(result);
  const texts = parsed.success
    ? parsed.data.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
    : [];
  return texts.length > 0 ? texts.join("\n") : (stringify(result) ?? "");
}

function offeredParts(parts: readonly unknown[]): string | undefined {
  const texts = parts.flatMap((part) => {
    const text = Option.getOrUndefined(textPart(part));
    return text === undefined ? [] : [text.text];
  });
  return texts.length === 0 ? undefined : texts.join("\n");
}

function offeredResult(
  toolName: string,
  result: unknown,
): { output?: string; sourceTruncated?: boolean | undefined } {
  const parts = Option.getOrUndefined(piOutput(result));
  if (parts === undefined) return {};
  const bash =
    toolName === "bash" ? Option.getOrUndefined(bashOutput(parts.structuredContent)) : undefined;
  if (bash !== undefined) return { output: bash.output, sourceTruncated: bash.truncated };
  const output = parts.content === undefined ? undefined : offeredParts(parts.content);
  return output === undefined
    ? {}
    : {
        output,
        sourceTruncated: Option.getOrUndefined(displayClip(parts.details))?.truncation.truncated,
      };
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
  const reportNative = createNativeReporter(nativeClient(process.env), process.env, true);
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
    activity: ObservedDetail[] = [],
    newSession = false,
  ): Promise<SessionReport> {
    const stamp = Effect.runSync(stampActivity);
    const input = observation(ctx, event);
    if (managedSession === undefined && process.env["BL_RUN_REFERENCE"] !== undefined)
      managedSession = input.nativeSessionId;
    local(ctx);
    return Effect.runPromise(
      reportNative({ ...input, nativeEvent, activity }, stamp, {
        unmanaged: managedSession !== undefined && managedSession !== input.nativeSessionId,
        newSession,
      }),
    );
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
    const input = toolInputText(event.args);
    await report(ctx, "metadata", "tool_execution_start", [
      observedText(
        {
          kind: "tool-started",
          turnId: turnId ?? null,
          callId: event.toolCallId,
          tool: event.toolName,
          ...activityExcerpt(input ?? ""),
        },
        input,
      ),
    ]);
  });
  pi.on("tool_execution_end", async (event, ctx) => {
    const result = offeredResult(event.toolName, event.result);
    await report(ctx, "metadata", "tool_execution_end", [
      observedText(
        {
          kind: "tool-ended",
          turnId: turnId ?? null,
          callId: event.toolCallId,
          tool: event.toolName,
          ...(event.isError
            ? activityExcerpt(legacyResultText(event.result), "tail")
            : { summary: "", truncated: false }),
          outcome: event.isError ? "failed" : "completed",
        },
        result.output,
        { sourceTruncated: result.sourceTruncated },
      ),
    ]);
  });
  pi.on("message_end", async (event, ctx) => {
    const message = messageSchema.safeParse(event.message);
    if (!message.success) return;
    const text = visibleMessageText(message.data.content);
    const offered =
      typeof message.data.content === "string"
        ? message.data.content
        : offeredParts(message.data.content);
    const detail = observedText(
      {
        kind: "message",
        role: message.data.role,
        turnId: turnId ?? null,
        ...activityExcerpt(text),
      },
      offered,
      { legacy: text.length > 0 },
    );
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
    await report(ctx, "metadata", "message_end", [detail]);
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

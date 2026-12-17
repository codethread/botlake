import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { NativeObservation } from "@botlake/native-session";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { NativeHookInput } from "./events.ts";

const nullableText = Schema.optional(Schema.NullOr(Schema.String));
const hookMetadata = Schema.decodeUnknownOption(
  Schema.Struct({
    reason: nullableText,
    thinking_level: nullableText,
    thinkingLevel: nullableText,
    effort: Schema.optional(Schema.NullOr(Schema.Struct({ level: nullableText }))),
  }),
);
const fileInput = Schema.decodeUnknownOption(
  Schema.Struct({
    file_path: nullableText,
    filePath: nullableText,
    path: nullableText,
    notebook_path: nullableText,
    notebookPath: nullableText,
    command: nullableText,
    cmd: nullableText,
  }),
);
const claudeAssistant = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("assistant"),
      message: Schema.Struct({
        model: Schema.String,
        content: Schema.Array(Schema.Struct({ type: Schema.String, text: nullableText })),
      }),
    }),
  ),
);
const transcriptTailBytes = 512 * 1024;

export type DialogueEvent =
  | { event: "session_start" | "session_end"; reason: string | null }
  | { event: "prompt" | "reply"; text: string }
  | { event: "file"; tool: string; file_path: string | null; command?: string | null };

interface DialogueObservation {
  /** The native session and observed metadata. */
  native: NativeObservation;
  /** Host-provided correlation, or locally assigned at Pi input. */
  promptId: string | null;
  /** Host invocation mode, not an inference from submit hooks or input source. */
  mode: string | null;
  /** Pi input source, only carried forward when correlated to that input. */
  source: string | null;
  /** Whether the session is separate from an inherited run. */
  unmanaged: boolean;
}

class DialogueAppendError extends Data.TaggedError("DialogueAppendError")<{ cause: unknown }> {}

export function captureHookDialogue(
  native: NativeObservation,
  unmanaged: boolean,
  input: NativeHookInput,
  raw: unknown,
  env: NodeJS.ProcessEnv,
) {
  const extra = Option.getOrUndefined(hookMetadata(raw));
  let event: DialogueEvent;
  switch (input.hook_event_name) {
    case "SessionStart":
      event = { event: "session_start", reason: input.source ?? extra?.reason ?? null };
      break;
    case "SessionEnd":
      event = { event: "session_end", reason: extra?.reason ?? input.source ?? null };
      break;
    case "UserPromptSubmit":
      if (input.prompt === undefined) return Effect.void;
      event = { event: "prompt", text: input.prompt };
      break;
    case "Stop":
      if (
        input.last_assistant_message === undefined ||
        input.last_assistant_message === null ||
        input.last_assistant_message === ""
      )
        return Effect.void;
      event = { event: "reply", text: input.last_assistant_message };
      break;
    case "PostToolUse": {
      if (input.tool_name === undefined) return Effect.void;
      const args = Option.getOrUndefined(fileInput(input.tool_input));
      event = {
        event: "file",
        tool: input.tool_name,
        file_path:
          args?.file_path ??
          args?.notebook_path ??
          (native.provider === "codex"
            ? (args?.filePath ?? args?.path ?? args?.notebookPath ?? null)
            : null),
        ...(native.provider === "codex" ? { command: args?.command ?? args?.cmd ?? null } : {}),
      };
      break;
    }
    case "PostToolUseFailure":
    case "PreToolUse":
      return Effect.void;
  }
  return captureDialogue(
    env,
    {
      native: {
        ...native,
        thinkingLevel:
          nonempty(extra?.thinking_level) ??
          nonempty(extra?.thinkingLevel) ??
          nonempty(extra?.effort?.level) ??
          (native.provider === "claude" ? nonempty(env["CLAUDE_EFFORT"]) : null),
      },
      unmanaged,
      promptId: nonempty(input.prompt_id) ?? nonempty(input.turn_id),
      mode: native.provider === "claude" ? nonempty(env["CLAUDE_CODE_ENTRYPOINT"]) : null,
      source: null,
    },
    event,
  );
}

/** Best-effort local capture. The host's registration and hook output do not depend on it. */
export function captureDialogue(
  env: NodeJS.ProcessEnv,
  observation: DialogueObservation,
  event: DialogueEvent,
) {
  return DateTime.now.pipe(
    Effect.flatMap((now) =>
      Effect.try({
        try: () => {
          appendRecord(env, observation, event, DateTime.formatIso(now));
        },
        catch: (cause) => new DialogueAppendError({ cause }),
      }),
    ),
    Effect.ignore,
  );
}

function appendRecord(
  env: NodeJS.ProcessEnv,
  { native, unmanaged, promptId, mode, source }: DialogueObservation,
  event: DialogueEvent,
  ts: string,
): void {
  const sid = native.nativeSessionId;
  if (nonempty(env["HARNESS_WINDOW_TITLE_CHILD"]) !== null || !/^[a-zA-Z0-9_-]{1,200}$/u.test(sid))
    return;
  const base = nonempty(env["XDG_STATE_HOME"]) ?? join(homedir(), ".local", "state");
  // A relative state directory must never resolve in the project. Reject symlinked state paths.
  if (!isAbsolute(base) || !isOwnedDirectory(base) || realpathSync(base) !== join(base, "."))
    return;
  const config = join(base, "botlake");
  if (
    !isOwnedDirectory(config) ||
    lstatSync(join(config, "dialogue.enabled"), { throwIfNoEntry: false })?.isFile() !== true
  )
    return;
  const directory = join(base, `${native.provider}-dialogue`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isOwnedDirectory(directory)) return;

  const [run, invocation, extra] =
    unmanaged || (env["BL_NATIVE_SESSION_ID"] !== undefined && env["BL_NATIVE_SESSION_ID"] !== sid)
      ? []
      : (env["BL_RUN_REFERENCE"]?.split(":") ?? []);
  const runId = nonempty(invocation) !== null && extra === undefined ? nonempty(run) : null;
  const transcriptPath = nonempty(native.sessionPath);
  const model =
    nonempty(native.model) ??
    (native.provider === "claude" && event.event === "reply" && transcriptPath !== null
      ? claudeReplyModel(transcriptPath, event.text)
      : null);
  const line = Buffer.from(
    `${JSON.stringify({
      v: 1,
      ...event,
      session_id: sid,
      prompt_id: promptId,
      ts,
      cwd: native.cwd,
      model,
      thinking_level: nonempty(native.thinkingLevel),
      botlake: {
        managed: runId !== null,
        run_id: runId,
        mode,
        source,
        transcript_path: transcriptPath,
      },
    })}\n`,
  );
  const fd = openSync(
    join(directory, `${sid}.jsonl`),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    // Opening without truncation and checking the descriptor also rejects FIFOs and hard links.
    if (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.geteuid?.() &&
      (stat.mode & 0o022) === 0
    )
      writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
}

function isOwnedDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return (
    stat !== undefined &&
    stat.isDirectory() &&
    stat.uid === process.geteuid?.() &&
    (stat.mode & 0o022) === 0
  );
}

function nonempty(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.trim().length === 0 ? null : value;
}

function claudeReplyModel(path: string, reply: string): string | null {
  // Only Claude's latest assistant model, never the rest of a transcript or any reasoning.
  try {
    if (!isAbsolute(path)) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const start = Math.max(0, stat.size - transcriptTailBytes);
      const tail = Buffer.alloc(stat.size - start);
      const size = readSync(fd, tail, 0, tail.byteLength, start);
      const lines = tail.toString("utf8", 0, size).split("\n");
      if (start > 0) lines.shift();
      for (const line of lines.toReversed()) {
        if (!line.includes('"assistant"')) continue;
        const parsed = claudeAssistant(line);
        if (Option.isNone(parsed)) continue;
        const { content, model } = parsed.value.message;
        const visible = content
          .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
          .join("\n");
        if (visible !== "") return visible === reply ? nonempty(model) : null;
      }
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

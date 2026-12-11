import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
  checkLake,
  idleWakeDeadline,
  mailInstruction,
  MailTimeout,
  openMailbox,
  pollMail,
  reportDelivery,
  traceMail,
  waitMail,
  type LakeSupport,
  type Mailbox,
} from "./client.ts";

// Claude and Codex share this hook wire protocol; the provider argument selects the identity.
const provider = z.enum(["codex", "claude"]).parse(Bun.argv[2]);
const session = { session_id: z.string().min(1), cwd: z.string().min(1) };
const hookInput = z.discriminatedUnion("hook_event_name", [
  z.object({
    hook_event_name: z.enum(["SessionStart", "PostToolUse", "PostToolUseFailure"]),
    ...session,
    agent_id: z.string().optional(),
  }),
  // Private events from the Claude idle mod (claude.ts): resolve the wake window, wait for
  // unannounced mail, then record the handoff once the woken turn has started.
  z.object({
    hook_event_name: z.literal("IdleMailDeadline"),
    ...session,
    turnEndedAt: z.number().int().nonnegative(),
  }),
  z.object({
    hook_event_name: z.literal("IdleMail"),
    ...session,
    expiresAt: z.number().int().nonnegative(),
  }),
  z.object({
    hook_event_name: z.literal("IdleMailDelivered"),
    ...session,
    ids: z.array(z.string()),
  }),
]);

const supportSchema = z.object({ active: z.boolean(), notice: z.string() });

let written = false;
let event: string | undefined;
try {
  const input = hookInput.parse(await Bun.stdin.json());
  event = input.hook_event_name;
  // Native subagents share the caller's session; only the root session owns the mailbox.
  const opened =
    "agent_id" in input && input.agent_id !== undefined
      ? null
      : await openMailbox({ provider, nativeSessionId: input.session_id }, input.cwd, process.env);
  const support =
    opened === null
      ? null
      : await sessionSupport(opened, input.session_id, event === "SessionStart");
  const box = support?.active === true ? opened : null;
  // Announce an outdated lake once, from whichever event checked it.
  const notice = support?.checked === true ? support.notice : "";
  if (notice !== "" && !event.startsWith("IdleMail")) {
    await output({ systemMessage: notice });
    written = true;
  } else if (input.hook_event_name === "IdleMailDeadline") {
    const expiresAt =
      box === null ? null : await idleWakeDeadline(box, provider, input.turnEndedAt);
    await output(expiresAt === null ? { inactive: true, notice } : { expiresAt });
  } else if (input.hook_event_name === "IdleMail") await idleMail(box, input.expiresAt);
  else if (input.hook_event_name === "IdleMailDelivered") {
    if (box !== null) {
      await reportDelivery(box, input.ids);
      await traceMail(box, { event: "idle-nudge", provider, ids: input.ids });
    }
    await output({});
  } else {
    const started = performance.now();
    const startup = input.hook_event_name === "SessionStart";
    const poll =
      box === null
        ? null
        : await pollMail(box).catch((error: unknown) => {
            // The compatibility check passed. Instruct the session even if its inbox is busy;
            // leave pending mail unannounced for the next tool or idle wait.
            if (startup && error instanceof MailTimeout) return { ids: [], notice: "" };
            throw error;
          });
    if (box === null || poll === null) await output({});
    else {
      const context = [startup ? mailInstruction(box) : "", poll.notice]
        .filter((part) => part.length > 0)
        .join("\n\n");
      await traceMail(box, {
        event: startup ? "session-start" : "tool-result",
        nativeEvent: input.hook_event_name,
        provider,
        sessionId: input.session_id,
        notice: poll.notice,
        durationMs: performance.now() - started,
      });
      await output(
        context === ""
          ? {}
          : {
              hookSpecificOutput: {
                hookEventName: input.hook_event_name,
                additionalContext: context,
              },
            },
      );
      written = true;
      // Record the handoff only after the host has the notice; a failed report leaves mail eligible.
      if (poll.ids.length > 0) await reportDelivery(box, poll.ids);
    }
  }
} catch (error) {
  const systemMessage = `Botlake mail hook failed: ${String(error)}`;
  process.stderr.write(`${systemMessage}\n`);
  if (!written) await output(busy(error) ?? { systemMessage });
}

// A busy lake is not an outage: the idle mod retries, and tool results look again on the next
// tool. Startup still reports it, because the identity instruction went unsaid.
function busy(error: unknown): object | undefined {
  if (!(error instanceof MailTimeout) || event === "SessionStart") return undefined;
  return event?.startsWith("IdleMail") === true ? { busy: true } : {};
}

// Hook processes are short-lived, so the session's verdict is kept in a temp file. SessionStart
// checks afresh; other events check only when no verdict exists, as after a plugin update.
async function sessionSupport(
  box: Mailbox,
  sessionId: string,
  fresh: boolean,
): Promise<LakeSupport & { checked: boolean }> {
  const key = createHash("sha256").update(`${provider}\0${sessionId}\0${box.workspace}`);
  const directory = join(tmpdir(), "botlake-mail");
  const file = join(directory, `${key.digest("hex").slice(0, 32)}.json`);
  if (!fresh) {
    const saved = await readFile(file, "utf8").catch(() => null);
    if (saved !== null) return { ...supportSchema.parse(JSON.parse(saved)), checked: false };
  }
  const support = await checkLake(box);
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify(support));
  return { ...support, checked: true };
}

// `inactive` tells the mod to stop: no lake, or a lake without a supported Mail.
async function idleMail(box: Mailbox | null, expiresAt: number): Promise<void> {
  const started = performance.now();
  const poll = box === null ? null : await waitMail(box, undefined, expiresAt);
  if (box === null || poll === null) {
    await output({ inactive: true });
    return;
  }
  const { ids, notice } = Date.now() < expiresAt ? poll : { ids: [], notice: "" };
  await traceMail(box, {
    event: "idle-wait",
    provider,
    expiresAt,
    ids,
    durationMs: performance.now() - started,
  });
  await output({ ids, notice });
}

function output(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => {
      if (error === undefined || error === null) resolve();
      else reject(error);
    });
  });
}

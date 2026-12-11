import { setTimeout as delay } from "node:timers/promises";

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
  type Mailbox,
} from "./client.ts";

// The pause between waits, and the first step of the backoff after a failed one.
const RETRY_MS = 5000;
const MAX_RETRY_MS = 60_000;
// A lake restart or a busy machine costs a wait or two; only a lasting failure is worth a notice.
const WARN_AFTER = 3;

interface PiContext {
  mode: "tui" | "rpc" | "print" | "json";
  isIdle(): boolean;
  ui: { notify(text: string, level: "warning"): void };
  cwd: string;
  sessionManager: { getSessionId(): string };
}

interface ToolContent {
  type: string;
  text?: string;
  [key: string]: unknown;
}

interface PiEvents {
  session_start: unknown;
  session_shutdown: unknown;
  agent_start: unknown;
  agent_end: { messages: { role: string; stopReason?: string }[] };
  before_agent_start: {
    systemPrompt: string;
    systemPromptOptions?: { sections: Record<string, string> };
  };
  tool_result: { content: ToolContent[] };
}

interface PiResults {
  session_start: void;
  session_shutdown: void;
  agent_start: void;
  agent_end: void;
  before_agent_start: { systemPrompt: string } | { message: PiMessage };
  tool_result: { content: ToolContent[] };
}

interface PiMessage {
  customType: string;
  content: string;
  display: boolean;
}

interface PiApi {
  sendMessage(message: PiMessage, options: { triggerTurn: true }): void;
  on<K extends keyof PiEvents>(
    event: K,
    handler: (
      event: PiEvents[K],
      ctx: PiContext,
    ) => Promise<PiResults[K] | void> | PiResults[K] | void,
  ): void;
}

interface Session {
  sessionId: string;
  box: Mailbox;
  queue: Promise<unknown>;
  idle?: AbortController;
  // If recording delivery failed, retry the receipt without starting another paid turn.
  handedOff: string[];
  // Mail stays inactive until the lake's version check passes.
  checked: boolean;
  checking: Promise<boolean> | undefined;
  failedChecks: number;
  // Until then, prompts and tool results go ahead without waiting for another check.
  nextCheckAt: number;
  // An outage the session has not been told about yet.
  outage: string | undefined;
}

export default function mailExtension(pi: PiApi): void {
  if (process.env["PI_SUBAGENT"] === "1" || process.env["PI_SUBAGENT_CHILD"] === "1") return;
  // Absent outside a lake, or when the lake does not select Mail.
  let session: Session | undefined;

  let lifetime: AbortController | undefined;
  const stop = () => {
    lifetime?.abort();
    session?.idle?.abort();
    session = undefined;
  };
  const isCurrent = (candidate: Session | undefined, ctx: PiContext): candidate is Session =>
    candidate !== undefined &&
    session === candidate &&
    candidate.sessionId === ctx.sessionManager.getSessionId();
  const checkSupport = (current: Session, ctx: PiContext): Promise<boolean> => {
    if (current.checked) return Promise.resolve(true);
    return (current.checking ??= checkLake(current.box)
      .then(({ active, notice }) => {
        if (!isCurrent(current, ctx)) return false;
        if (active) current.checked = true;
        else session = undefined;
        if (notice !== "") ctx.ui.notify(notice, "warning");
        return active;
      })
      .catch((error: unknown) => {
        current.failedChecks += 1;
        // Startup is often the only busy moment, so the first prompt checks again at once.
        if (current.failedChecks > 1)
          current.nextCheckAt = Date.now() + retryPause(current.failedChecks);
        if (current.failedChecks === 2) current.outage = errorMessage(error);
        throw error;
      })
      .finally(() => {
        current.checking = undefined;
      }));
  };
  // Hooks can recover from a busy startup, but no pending check admits Mail.
  const activeSession = async (ctx: PiContext) => {
    const current = session;
    if (!isCurrent(current, ctx)) return;
    if (!current.checked && Date.now() < current.nextCheckAt) return;
    if (!(await checkSupport(current, ctx).catch(() => false))) return;
    return isCurrent(current, ctx) ? current : undefined;
  };
  // A message stays in the transcript, so one tells the model even where Pi has no UI.
  const reportOutage = (ctx: PiContext) => {
    if (!isCurrent(session, ctx) || session.outage === undefined) return;
    const content = `Mail unavailable: ${session.outage}. If the lake recovers, new mail appears after a later tool call.`;
    session.outage = undefined;
    return { message: { customType: "botlake-mail", content, display: true } };
  };
  pi.on("session_shutdown", stop);
  pi.on("session_start", async (_, ctx) => {
    stop();
    lifetime = new AbortController();
    const { signal } = lifetime;
    const sessionId = ctx.sessionManager.getSessionId();
    const box = await openMailbox(
      { provider: "pi", nativeSessionId: sessionId },
      ctx.cwd,
      process.env,
    );
    if (box === null || signal.aborted) return;
    const current: Session = {
      sessionId,
      box,
      queue: Promise.resolve(),
      handedOff: [],
      checked: false,
      checking: undefined,
      failedChecks: 0,
      nextCheckAt: 0,
      outage: undefined,
    };
    session = current;
    await checkSupport(current, ctx).catch(() => false);
    if (isCurrent(current, ctx))
      await traceMail(box, { event: "session-start", provider: "pi", sessionId });
  });
  pi.on("agent_start", (_, ctx) => {
    if (isCurrent(session, ctx)) session.idle?.abort();
  });
  pi.on("agent_end", (event, ctx) => {
    const current = session;
    if (!isCurrent(current, ctx) || ctx.mode !== "tui") return;
    // This event also fires for aborted or failed runs. Only an actual model response arms Mail.
    const response = event.messages.findLast((message) => message.role === "assistant");
    if (response?.stopReason !== "stop" && response?.stopReason !== "length") return;
    current.idle?.abort();
    const idle = new AbortController();
    current.idle = idle;
    const turnEndedAt = Date.now();
    void watchIdleMail(pi, ctx, current, idle.signal, turnEndedAt, {
      stillCurrent: () => isCurrent(current, ctx),
      checkSupport: () => checkSupport(current, ctx),
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const current = await activeSession(ctx);
    if (!isCurrent(current, ctx)) return reportOutage(ctx);
    const instruction = mailInstruction(current.box);
    if (event.systemPromptOptions !== undefined) {
      event.systemPromptOptions.sections["botlake-mail"] = instruction;
      return;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${instruction}` };
  });

  pi.on("tool_result", async (event, ctx) => {
    const current = await activeSession(ctx);
    if (!isCurrent(current, ctx)) return;
    return serialize(current, async () =>
      isCurrent(current, ctx) ? appendMailNotice(current.box, event.content) : undefined,
    );
  });
}

async function watchIdleMail(
  pi: PiApi,
  ctx: PiContext,
  current: Session,
  signal: AbortSignal,
  turnEndedAt: number,
  admission: { stillCurrent: () => boolean; checkSupport: () => Promise<boolean> },
): Promise<void> {
  let misses = 0;
  let expiresAt: number | undefined;
  const isCurrent = () => !signal.aborted && admission.stillCurrent();
  const canWake = (deadline: number) => isCurrent() && ctx.isIdle() && Date.now() < deadline;
  while (isCurrent()) {
    try {
      if (expiresAt === undefined) {
        if (!(await admission.checkSupport()) || !isCurrent()) return;
        const deadline = await idleWakeDeadline(current.box, "pi", turnEndedAt);
        if (deadline === null || !isCurrent()) return;
        expiresAt = deadline;
      }
      const deadline = expiresAt;
      if (Date.now() >= deadline) return;
      if (canWake(deadline)) {
        // Hold outside the lane, so active tool results never queue behind the wait.
        const waited = await waitMail(current.box, signal, deadline);
        if (waited === null) return;
        if (waited.ids.length > 0 && canWake(deadline))
          await serialize(current, async () => {
            if (!canWake(deadline)) return;
            const poll = await pollMail(current.box);
            // Mail may already have been delivered via a tool, or this window may be stale.
            if (poll === null || poll.ids.length === 0 || !canWake(deadline)) return;
            if (poll.ids.some((id) => !current.handedOff.includes(id))) {
              pi.sendMessage(
                { customType: "botlake-mail", content: poll.notice, display: true },
                { triggerTurn: true },
              );
              current.handedOff = poll.ids;
              await traceMail(current.box, { event: "idle-nudge", provider: "pi", ids: poll.ids });
            }
            await reportDelivery(current.box, poll.ids);
            current.handedOff = [];
          });
        misses = 0;
      }
    } catch (error) {
      if (!isCurrent()) return;
      misses += 1;
      if (misses === WARN_AFTER)
        ctx.ui.notify(`Mail unavailable: ${errorMessage(error)}`, "warning");
    }
    const pause = Math.min(retryPause(misses), (expiresAt ?? Infinity) - Date.now());
    if (!isCurrent() || pause <= 0) return;
    try {
      await delay(pause, undefined, { signal, ref: false });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}

function retryPause(misses: number): number {
  return Math.min(RETRY_MS * 2 ** misses, MAX_RETRY_MS);
}

// The idle watcher's handoff and tool results share a lane from poll through receipt.
function serialize<T>(session: Session, operation: () => Promise<T>): Promise<T> {
  const result = session.queue.then(operation);
  session.queue = result.catch(() => null);
  return result;
}

async function appendMailNotice(
  box: Mailbox,
  content: ToolContent[],
): Promise<{ content: ToolContent[] }> {
  const startedAt = performance.now();
  let notice = "";
  try {
    const poll = await pollMail(box);
    notice = poll?.notice ?? "";
    if (poll !== null && poll.ids.length > 0) await reportDelivery(box, poll.ids);
  } catch (error) {
    // A busy lake is not an outage; the mail stays eligible for the next tool result.
    if (!(error instanceof MailTimeout))
      notice = [notice, `Mail unavailable: ${errorMessage(error)}`]
        .filter((part) => part.length > 0)
        .join("\n");
  }
  await traceMail(box, {
    event: "tool-result",
    provider: "pi",
    notice,
    durationMs: performance.now() - startedAt,
  });
  return notice.length === 0
    ? { content }
    : { content: [...content, { type: "text", text: notice }] };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return Array.from(message).slice(0, 200).join("");
}

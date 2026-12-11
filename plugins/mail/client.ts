import { execFile } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";

import { nativeWorkspace, sessionIdentity, type NativeSession } from "@botlake/native-session";
import { z } from "zod";

import { renderSummary } from "./summary.ts";

const inboxSchema = z.compile(
  z.object({
    messages: z.array(
      z.object({
        id: z.string(),
        from: z.string(),
        to: z.string(),
        subject: z.string(),
        urgent: z.boolean(),
      }),
    ),
    nextOffset: z.number().nullable(),
  }),
);
const receiptSchema = z.compile(z.object({ ids: z.array(z.string()), recorded: z.literal(true) }));
const lakeInfoSchema = z.compile(
  z.object({
    name: z.string(),
    extensions: z.array(
      z.object({
        name: z.string(),
        packageJson: z.string().nullable(),
        // Absent before lake info reported extension versions.
        version: z.string().nullable().optional(),
      }),
    ),
  }),
);
const packageSchema = z.compile(z.object({ version: z.string() }));

/**
 * The oldest Mail extension this client works with: 0.7.4 is the first published Mail with every
 * command sent here (idle-window and wait). Raise it by hand when the client adopts a newer Mail
 * command, not on every release.
 */
export const MIN_MAIL_VERSION = "0.7.4";

/** Whether a session may use its lake's Mail. `notice` explains an outdated lake. */
export interface LakeSupport {
  active: boolean;
  notice: string;
}

/** A native session's mailbox in the lake it reports to. */
export interface Mailbox {
  workspace: string;
  identity: string;
  env: NodeJS.ProcessEnv;
}

export interface MailPoll {
  notice: string;
  ids: string[];
}

type MailRequest =
  | { command: "idle-window"; provider: string }
  | { command: "list"; to: string; status: string[]; limit: number }
  | { command: "delivered"; ids: string[] }
  | { command: "wait"; timeoutSecs: number };

const promptMsSchema = z.coerce.number().int().min(1).max(2_147_483_647);
// One held request replaces this many seconds of polling. Kept short because a host that cannot
// cancel the wait (Claude after /clear, any host after a crash) is stuck with it until it ends.
const WAIT_SECS = 120;
const windowSchema = z.object({ seconds: z.number().int().nonnegative() });

/** `bl` gave no answer in time. The lake may only be busy; mail stays eligible. */
export class MailTimeout extends Error {}

/** Null outside any lake; the session then has no mailbox to announce. */
export async function openMailbox(
  session: NativeSession,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Mailbox | null> {
  const workspace = await nativeWorkspace(cwd, env);
  return workspace === null ? null : { workspace, identity: sessionIdentity(session), env };
}

/**
 * Check once per session that the lake selects a Mail this client supports. The supervisor answers
 * `botlake lake info` from the lake's startup snapshot, without a round trip into the lake. Lakes
 * from before extension versions were reported (0.7.4 and earlier) still name Mail's package.json.
 */
export async function checkLake(box: Mailbox): Promise<LakeSupport> {
  const info = lakeInfoSchema.parse(
    JSON.parse(
      await execute(
        "botlake lake info",
        box.env,
        "botlake",
        ["lake", "info", "--workspace", box.workspace],
        promptMs(box),
      ),
    ),
  );
  const mail = info.extensions.find((extension) => extension.name === "mail");
  if (mail === undefined) return { active: false, notice: "" };
  let version = mail.version ?? null;
  if (version === null && mail.packageJson !== null)
    version = packageSchema.parse(JSON.parse(await readFile(mail.packageJson, "utf8"))).version;
  if (version === null) throw new Error(`lake ${info.name} reports no Mail version`);
  if (!olderThan(version, MIN_MAIL_VERSION)) return { active: true, notice: "" };
  return {
    active: false,
    notice: `Botlake mail is off for this session: lake ${info.name} runs Mail ${version}, this plugin needs ${MIN_MAIL_VERSION} or later. Upgrade the lake's @botlake packages, then run: botlake lake restart --workspace ${box.workspace}`,
  };
}

export function mailInstruction(box: Mailbox): string {
  return `Your Botlake mail identity is ${box.identity}. Load the mail primer once per session. Command:\n${callerCommand(box)} prime mail`;
}

/**
 * Poll lean summaries without changing delivery or acknowledgement state.
 * Null when the lake does not select Mail.
 */
export async function pollMail(box: Mailbox): Promise<MailPoll | null> {
  return summarize(
    box,
    await invokeMail(
      box,
      { command: "list", to: box.identity, status: ["sent"], limit: 100 },
      promptMs(box),
    ),
  );
}

/** Query the session's lake; the window starts at turn completion, not at this request. */
export async function idleWakeDeadline(
  box: Mailbox,
  provider: string,
  turnEndedAt: number,
): Promise<number | null> {
  const result = await invokeMail(box, { command: "idle-window", provider }, promptMs(box));
  return result === null ? null : turnEndedAt + windowSchema.parse(result).seconds * 1000;
}

/** Wait at most one budget within the wake window. Callers recheck expiry at handoff. */
export async function waitMail(
  box: Mailbox,
  signal: AbortSignal | undefined,
  expiresAt: number,
): Promise<MailPoll | null> {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return { ids: [], notice: "" };
  const timeoutSecs = Math.min(WAIT_SECS, Math.ceil(remaining / 1000));
  const response = await invokeMail(
    box,
    { command: "wait", timeoutSecs },
    (timeoutSecs + 15) * 1000,
    ["--timeout", `${timeoutSecs + 10}s`],
    signal,
  );
  return summarize(box, response);
}

export async function reportDelivery(
  box: Mailbox,
  ids: string[],
  timeoutMs = promptMs(box),
): Promise<void> {
  receiptSchema.parse(await invokeMail(box, { command: "delivered", ids }, timeoutMs));
}

export async function traceMail(box: Mailbox, observation: Record<string, unknown>): Promise<void> {
  const trace = box.env["BL_MAIL_TRACE"];
  if (trace === undefined) return;
  try {
    await appendFile(
      trace,
      `${JSON.stringify({ at: Date.now(), identity: box.identity, ...observation })}\n`,
    );
  } catch (error) {
    // Optional experiment diagnostics must not consume or replace a mail notification.
    process.stderr.write(`Botlake mail trace unavailable: ${String(error)}\n`);
  }
}

/** How long a session waits for one answer. Tests raise it to separate behavior from speed. */
export function promptMs(box: Mailbox): number {
  const configured = box.env["BL_MAIL_PROMPT_MS"];
  return configured === undefined ? 2000 : promptMsSchema.parse(configured);
}

function summarize(box: Mailbox, response: unknown): MailPoll | null {
  if (response === null) return null;
  const inbox = inboxSchema.parse(response);
  return {
    notice: renderSummary(inbox.messages, `${callerCommand(box)} mail inbox`),
    ids: inbox.messages.map((message) => message.id),
  };
}

/** Null when the lake does not select Mail. */
async function invokeMail(
  box: Mailbox,
  request: MailRequest,
  timeoutMs: number,
  flags: string[] = [],
  signal?: AbortSignal,
): Promise<unknown> {
  let stdout: string;
  try {
    stdout = await execute(
      `bl mail ${request.command}`,
      box.env,
      box.env["BL_BIN"] ?? "bl",
      [
        "--workspace",
        box.workspace,
        "--identity",
        box.identity,
        ...flags,
        "--input",
        JSON.stringify(request),
        "mail",
      ],
      timeoutMs,
      signal,
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes("Unknown op: mail")) return null;
    throw error;
  }
  try {
    return JSON.parse(stdout);
  } catch (parseError) {
    throw new Error("Invalid mailbox response", { cause: parseError });
  }
}

function execute(
  label: string,
  env: NodeJS.ProcessEnv,
  binary: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { env, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        // Node reports its own timeout kill as a bare "Command failed" with no output.
        else if (error.killed === true)
          reject(
            new MailTimeout(`${label} gave no answer within ${timeoutMs / 1000}s`, {
              cause: error,
            }),
          );
        else
          reject(new Error(stderr.trim() === "" ? error.message : stderr.trim(), { cause: error }));
      },
    );
  });
}

// Semver precedence for release versions; a prerelease sorts before its release.
function olderThan(version: string, minimum: string): boolean {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(-[^+]+)?/u.exec(value);
    if (match === null) throw new Error(`Invalid Mail version: ${value}`);
    return { release: match.slice(1, 4).map(Number), prerelease: match[4] !== undefined };
  };
  const [lake, floor] = [parse(version), parse(minimum)];
  for (const [index, part] of lake.release.entries()) {
    const other = floor.release[index] ?? 0;
    if (part !== other) return part < other;
  }
  return lake.prerelease && !floor.prerelease;
}

// Managed runs inherit BL_WORKSPACE and may work in another lake's checkout; direct sessions
// resolve their lake from the working directory.
function callerCommand(box: Mailbox): string {
  const binary = box.env["BL_BIN"] === undefined ? "bl" : '"$BL_BIN"';
  const workspace = box.env["BL_WORKSPACE"] === undefined ? "" : ' --workspace "$BL_WORKSPACE"';
  return `${binary}${workspace} --identity '${box.identity.replaceAll("'", "'\\''")}'`;
}

// A disposable lake for the active routes: its own supervisor, home and workspace, with Identity,
// Agents and Mail, the arrangement the mail plugin blackbox uses. Hooks find it from their working
// directory, as a global install would. It serves the candidate checkout, and every variant's
// plugin talks to it, so the lake is the same on both sides of a comparison.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { executables } from "../../tests/blackbox/fixtures/executables.ts";
import { systemWithExecutables } from "../../tests/blackbox/fixtures/system.ts";
import { Invalid, spawn } from "./process.ts";

const nodes = z.object({
  nodes: z.array(
    z.object({
      attributes: z.object({
        "identity/id": z.string(),
        "identity/native-event": z.string(),
        "identity/observed-at": z.number(),
      }),
    }),
  ),
});
interface Registration {
  identity: string;
  /** The last native event the lake recorded for the session, and when. */
  nativeEvent: string;
  observedAt: number;
}
const commandTimeoutMs = 60_000;
const subjectBody = "Body stays behind the CLI";

export interface Lake {
  /** The lake's workspace, and a directory inside it where sessions work. */
  workspace: string;
  cwd: string;
  /** What a hook or host process needs to find this lake, and nothing else. */
  env: Record<string, string>;
  /** The command that sends `subject` to `to`, for a process that seeds its own mail. */
  sendCommand(to: string, subject: string): string[];
  send(to: string, subject: string): Promise<void>;
  /** What the lake has recorded for a native session, if it has registered it. */
  registration(provider: string, nativeSessionId: string): Promise<Registration | undefined>;
  close(): Promise<void>;
}

function required(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (value === undefined) throw new Invalid(`the lake fixture has no ${key}`);
  return value;
}

export async function openLake(root: string, scratch: string): Promise<Lake> {
  const bins = executables(process.env["BOTLAKE_TEST_BUILD_BIN"] ?? join(root, "out"));
  for (const file of [bins.botlake, bins.bl])
    if (!existsSync(file)) throw new Invalid(`${file} is missing; run mise run build:cli`);
  const host = await systemWithExecutables(bins, commandTimeoutMs);
  try {
    const workspace = await host.workspace("plugin-startup", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-agents",
      "@botlake/extension-mail",
    ]);
    const home = join(scratch, "hook-home");
    const tmp = join(scratch, "hook-tmp");
    const cwd = join(workspace, "src");
    await Promise.all([mkdir(home), mkdir(tmp), mkdir(cwd)]);
    const env = fixtureEnv(host.home, {
      PATH: required(host.env, "PATH"),
      HOME: home,
      // Mail keeps each session's lake verdict under the temporary directory.
      TMPDIR: tmp,
      BL_CORE: required(host.env, "BL_CORE"),
      BL_BIN: bins.bl,
    });
    await spawn(["git", "init", "-q", workspace], { cwd: scratch, env, watchdogMs: 30_000 });
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const sendCommand = (to: string, subject: string) => [
      bins.bl,
      "--workspace",
      workspace,
      "--identity",
      "sender",
      "--input",
      JSON.stringify({ command: "send", to, subject, body: subjectBody }),
      "mail",
    ];
    return {
      workspace,
      cwd,
      env,
      sendCommand,
      async send(to, subject) {
        await spawn(sendCommand(to, subject), { cwd: scratch, env, watchdogMs: 30_000 });
      },
      async registration(provider, nativeSessionId) {
        const equals = (attr: string, value: string | boolean) => ({
          op: "=",
          field: { attr },
          value,
        });
        const input = {
          command: "list",
          lean: false,
          limit: 1,
          where: {
            op: "and",
            args: [
              equals("identity/session", true),
              equals("identity/provider", provider),
              equals("identity/native-session-id", nativeSessionId),
            ],
          },
        };
        const { stdout } = await spawn(
          [bins.bl, "--workspace", workspace, "--input", JSON.stringify(input), "node"],
          { cwd: scratch, env, watchdogMs: 30_000 },
        );
        const found = nodes.parse(JSON.parse(stdout)).nodes[0]?.attributes;
        return found === undefined
          ? undefined
          : {
              identity: found["identity/id"],
              nativeEvent: found["identity/native-event"],
              observedAt: found["identity/observed-at"],
            };
      },
      close: () => host.close(),
    };
  } catch (error) {
    await host.close();
    throw error;
  }
}

import { z } from "zod";

import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { withSessionUsage, withToolResult } from "./adapters/contract.ts";
import { hookEventSchema } from "./adapters/events.ts";
import { reportNative } from "./session.ts";

const adapters = { codex, claude };
const hookProviderSchema = z.compile(z.enum(["codex", "claude"]));
const provider = hookProviderSchema.parse(Bun.argv[2]);
try {
  const adapter = adapters[provider];
  const input = hookEventSchema.parse(await Bun.stdin.json());
  if (input.agent_id !== undefined) process.stdout.write("{}\n");
  else {
    const event = await withToolResult(
      adapter,
      await withSessionUsage(adapter, adapter.decode(input), process.env),
    );
    const report = await reportNative(event.observation, process.env, {
      unmanaged: event.unmanaged,
      newSession:
        input.hook_event_name === "SessionStart" &&
        input.source !== "resume" &&
        input.source !== "compact",
    });
    process.stdout.write(`${JSON.stringify(await adapter.deliver(event, report, process.env))}\n`);
  }
} catch (error) {
  // A malformed host event is visible, but an attribution integration never blocks native work.
  process.stderr.write(`Botlake native adapter failed: ${String(error)}\n`);
  process.stdout.write(
    `${JSON.stringify({ systemMessage: `Botlake native adapter failed: ${String(error)}` })}\n`,
  );
}

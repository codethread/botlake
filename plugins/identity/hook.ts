import * as Effect from "effect/Effect";
import { z } from "zod";

import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import { withSessionUsage, withToolResult } from "./adapters/contract.ts";
import { captureHookDialogue } from "./adapters/dialogue.ts";
import { hookEventSchema } from "./adapters/events.ts";
import { nativeClient } from "./client.ts";
import { createNativeReporter, stampActivity } from "./session.ts";

const adapters = { codex, claude };
const hookProviderSchema = z.compile(z.enum(["codex", "claude"]));
const provider = hookProviderSchema.parse(Bun.argv[2]);
try {
  const stamp = Effect.runSync(stampActivity);
  const adapter = adapters[provider];
  const raw: unknown = await Bun.stdin.json();
  const input = hookEventSchema.parse(raw);
  if (input.agent_id !== undefined) process.stdout.write("{}\n");
  else {
    const native = adapter.decode(input);
    const { activity: _, ...metadata } = native.observation;
    Effect.runSync(captureHookDialogue(metadata, native.unmanaged, input, raw, process.env));
    const event = await withToolResult(
      adapter,
      await withSessionUsage(adapter, native, process.env),
    );
    const reportNative = createNativeReporter(nativeClient(process.env), process.env);
    const report = await Effect.runPromise(
      reportNative(event.observation, stamp, {
        unmanaged: event.unmanaged,
        newSession:
          input.hook_event_name === "SessionStart" &&
          input.source !== "resume" &&
          input.source !== "compact",
      }),
    );
    process.stdout.write(`${JSON.stringify(await adapter.deliver(event, report, process.env))}\n`);
  }
} catch {
  // A malformed host event is visible, but an attribution integration never blocks native work.
  const systemMessage = "Botlake native adapter failed";
  process.stderr.write(`${systemMessage}\n`);
  process.stdout.write(`${JSON.stringify({ systemMessage })}\n`);
}

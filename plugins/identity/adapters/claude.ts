import { appendFile } from "node:fs/promises";

import { identityInstruction } from "@botlake/native-session";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sessionEnvironment } from "../session.ts";
import { contextOutput, type HookAdapter } from "./contract.ts";
import { hookObservation, type NativeHookInput } from "./events.ts";
import { claudeSessionUsage } from "./usage.ts";

const readResponse = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("text"),
    file: Schema.Struct({ content: Schema.String }),
  }),
);

const bashResponse = Schema.decodeUnknownOption(
  Schema.Struct({
    stdout: Schema.optionalKey(Schema.String),
    stderr: Schema.optionalKey(Schema.String),
    isImage: Schema.optionalKey(Schema.Boolean),
    persistedOutputPath: Schema.optionalKey(Schema.String),
    persistedOutputSize: Schema.optionalKey(Schema.Int),
  }),
);

export const claude: HookAdapter = {
  provider: "claude",
  decode(event) {
    return {
      nativeEvent: event.hook_event_name,
      context: event.hook_event_name === "SessionStart",
      unmanaged: event.source === "clear",
      observation: {
        nativeSessionId: event.session_id,
        ...hookObservation(event, "claude", claudeResult(event)),
      },
    };
  },
  sessionUsage: claudeSessionUsage,
  async deliver(event, report, env) {
    const path = env["CLAUDE_ENV_FILE"];
    if (event.nativeEvent === "SessionStart" && path !== undefined) {
      const exports = Object.entries(sessionEnvironment(event.observation, env)).map(
        ([key, value]) =>
          value === undefined
            ? `unset ${key}`
            : `export ${key}='${value.replaceAll("'", "'\\''")}'`,
      );
      try {
        await appendFile(path, `${exports.join("\n")}\n`);
        return contextOutput(event, {
          ...report,
          instruction: identityInstruction(report.identity, true),
        });
      } catch {
        const message = "Botlake shell identity unavailable";
        process.stderr.write(`${message}\n`);
        return contextOutput(event, { ...report, error: message });
      }
    }
    // Hosts without CLAUDE_ENV_FILE still get identity context.
    return contextOutput(event, report);
  },
};

function claudeResult(
  event: NativeHookInput,
): { output: string; sourceTruncated?: boolean } | undefined {
  if (event.hook_event_name !== "PostToolUse") return;
  const offered = event.tool_response;
  if (typeof offered === "string") return { output: offered };
  if (event.tool_name === "Read") {
    const response = Option.getOrUndefined(readResponse(offered));
    return response === undefined ? undefined : { output: response.file.content };
  }
  if (event.tool_name !== "Bash") return;
  const response = Option.getOrUndefined(bashResponse(offered));
  if (response === undefined || response.isImage === true) return;
  const { stdout, stderr, persistedOutputPath, persistedOutputSize } = response;
  if (stdout === undefined && stderr === undefined) return;
  // These fields are separate streams, so concatenation cannot reconstruct interleaving.
  const output = [stdout, stderr]
    .filter((stream) => stream !== undefined && stream.length > 0)
    .join("\n");
  // The marker is evidence of clipping, not a path to read or send.
  const sourceTruncated =
    persistedOutputPath !== undefined &&
    persistedOutputPath.length > 0 &&
    persistedOutputSize !== undefined &&
    persistedOutputSize > Buffer.byteLength(output);
  return sourceTruncated ? { output, sourceTruncated } : { output };
}

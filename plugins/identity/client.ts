import { Buffer } from "node:buffer";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import {
  bindingSchema,
  type NativeBinding,
  type NativeRegistration,
} from "@botlake/native-session";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const coreStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ coreVersion: Schema.String })),
);
const jsonReply = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const stableVersion =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const maxReplyBytes = 1024 * 1024;

class NativeClientError extends Data.TaggedError("NativeClientError")<{
  stage: "lake status" | "lake start" | "native registration" | "native acknowledgement";
}> {}

export interface NativeClient {
  /** Negotiate from the existing readiness reply, with a single start allowed for a new session. */
  prepare(
    workspace: string,
    newSession: boolean,
  ): Effect.Effect<"legacy" | "v1", NativeClientError>;
  /** Write one registration on stdin and accept only the expected native binding. */
  register(
    route: { workspace: string; identity: string },
    input: NativeRegistration,
    attempt: "first" | "retry",
  ): Effect.Effect<NativeBinding, NativeClientError>;
}

export function nativeClient(env: NodeJS.ProcessEnv): NativeClient {
  return {
    prepare(workspace, newSession) {
      const status = execute(
        "botlake",
        ["lake", "status", "--workspace", workspace],
        750,
        "lake status",
        env,
      );
      return status.pipe(
        Effect.catch((error) =>
          newSession
            ? execute(
                "botlake",
                ["lake", "start", "--workspace", workspace],
                1250,
                "lake start",
                env,
              )
            : Effect.fail(error),
        ),
        Effect.map((reply) => {
          const version = Option.getOrUndefined(coreStatus(reply))?.coreVersion.match(
            stableVersion,
          );
          return version !== undefined &&
            version !== null &&
            (version[1] !== "0" || Number(version[2]) >= 19)
            ? "v1"
            : "legacy";
        }),
      );
    },
    register({ workspace, identity }, input, attempt) {
      return Effect.try({
        try: () => JSON.stringify({ command: "native", ...input }),
        catch: () => new NativeClientError({ stage: "native registration" }),
      }).pipe(
        Effect.flatMap((stdin) =>
          execute(
            env["BL_BIN"] ?? "bl",
            ["--workspace", workspace, "--identity", identity, "--input", "-", "agent"],
            attempt === "first" ? 4000 : 3000,
            "native registration",
            env,
            stdin,
          ),
        ),
        Effect.flatMap((reply) => {
          const binding = bindingSchema.safeParse(Option.getOrUndefined(jsonReply(reply)));
          return binding.success && binding.data.identity === identity
            ? Effect.succeed(binding.data)
            : Effect.fail(new NativeClientError({ stage: "native acknowledgement" }));
        }),
      );
    },
  };
}

// -- Private helpers --

function execute(
  file: string,
  args: string[],
  timeout: number,
  stage: NativeClientError["stage"],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Effect.Effect<string, NativeClientError> {
  const failure = new NativeClientError({ stage });
  return Effect.callback<string, NativeClientError>((resume) => {
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      // No shell, no stderr buffer, and no payload in argv or in errors.
      child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      resume(Effect.fail(failure));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    let closed = false;
    const stop = () => {
      failed = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill("SIGKILL");
    };
    child.once("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      closed = true;
      resume(
        code === 0 && !failed
          ? Effect.succeed(Buffer.concat(chunks, size).toString("utf8"))
          : Effect.fail(failure),
      );
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (size + chunk.length > maxReplyBytes) stop();
      else {
        size += chunk.length;
        chunks.push(chunk);
      }
    });
    child.stdout.on("error", stop);
    child.stdin.on("error", stop);
    child.stdin.end(stdin);
    // Timeouts and interruption close the writer and reap this attempt before another is run.
    return Effect.callback<void>((done) => {
      if (closed) done(Effect.void);
      else {
        child.once("close", () => {
          done(Effect.void);
        });
        stop();
      }
    });
  }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(failure) }));
}

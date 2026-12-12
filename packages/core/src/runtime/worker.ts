import { resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { z } from "zod";

import { botlakeServices } from "../compat-r1.ts";
import { encode, Fault, isFault, requireValue } from "../core/json.ts";
import { environmentSchema, workerMessageSchema } from "./protocol.ts";
import { Runtime, isStream } from "./runtime.ts";
import { loadWorkspace } from "./workspace-config.ts";

const workerDataSchema = z.compile(
  z.object({
    workspace: z.string(),
    botlakeSocket: z.string(),
    env: environmentSchema,
  }),
);

const data = workerDataSchema.parse(workerData);

const port = requireValue(parentPort, "Workspace entry must run in a Worker");

const runtime = new Runtime({
  database: resolve(data.workspace, ".botlake/world.db"),
  workspace: data.workspace,
  env: data.env,
  ...botlakeServices(data.botlakeSocket, data.workspace),
  onFatal(error) {
    port.postMessage({ fatal: errorFrame(error) });
  },
});

const controllers = new Map<string, { controller: AbortController; disconnect(): void }>();

port.on("message", (raw: unknown) => {
  if (raw === "stop") {
    const stopping = runtime.stop();
    for (const { controller } of controllers.values())
      controller.abort(new Fault("cancelled", "Worker stopped"));

    void (async () => {
      try {
        await stopping;
        port.postMessage({ stopped: true });
      } catch (error) {
        port.postMessage({ stopped: true, stop_error: errorFrame(error) });
      } finally {
        port.close();
      }
    })();
    return;
  }

  void (async () => {
    const message = workerMessageSchema.parse(raw);
    if ("cancel" in message) {
      controllers.get(message.cancel)?.disconnect();
      return;
    }

    const request = message;
    const controller = new AbortController();
    const caller = { departed: false };
    controllers.set(request.invocation_id, {
      controller,
      disconnect() {
        caller.departed = true;
        controller.abort(new Fault("cancelled", "Caller disconnected"));
      },
    });
    function send(frame: unknown): void {
      if (caller.departed) return;
      port.postMessage({
        request_id: request.request_id,
        invocation_id: request.invocation_id,
        frame: `${encode(frame)}\n`,
      });
    }

    let streaming = false;
    let textOutput = false as boolean;
    try {
      const result = await runtime.invoke(
        request.name,
        request.argv ?? ("input" in request ? request.input : {}),
        {
          ...(request.argv === undefined ? {} : { argv: true }),
          ...(request.timeout_ms === undefined ? {} : { timeoutMs: request.timeout_ms }),
          requestId: request.request_id,
          ...(request.identity === undefined ? {} : { identity: request.identity }),
          env: request.env,
          ...(request.payloads === undefined ? {} : { payloads: request.payloads }),
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          ...(request.worktree_root === undefined ? {} : { worktreeRoot: request.worktree_root }),
          ...(request.git_common_dir === undefined ? {} : { gitCommonDir: request.git_common_dir }),
          terminal: { isTTY: request.is_tty ?? false, columns: request.tty_col ?? null },
          outputFormat: request.output_format ?? "auto",
          onText: () => {
            if (streaming) throw new Fault("output", "Text output cannot be streamed");
            textOutput = true;
          },
          signal: controller.signal,
        },
      );

      if (isStream(result)) {
        if (textOutput) throw new Fault("output", "Text output cannot be streamed");
        streaming = true;
        send({ protocol_version: 1, request_id: request.request_id, stream: true });
        for await (const item of result) {
          if (caller.departed) break;
          send(item);
        }
        send({
          protocol_version: 1,
          request_id: request.request_id,
          done: true,
          success: true,
          result: null,
        });
      } else {
        if (textOutput && typeof result !== "string")
          throw new Fault("output", "Text output must be a string");
        send({ ok: true, result, ...(textOutput ? { content_type: "text/plain" } : {}) });
      }
    } catch (error) {
      send(
        streaming
          ? {
              protocol_version: 1,
              request_id: request.request_id,
              done: true,
              success: false,
              error: errorFrame(error),
            }
          : { ok: false, error: errorFrame(error) },
      );
    } finally {
      controllers.delete(request.invocation_id);
      port.postMessage({
        request_id: request.request_id,
        invocation_id: request.invocation_id,
        end: true,
      });
    }
  })().catch((error: unknown) => {
    port.postMessage({ fatal: errorFrame(error) });
  });
});
try {
  const { extensions, info } = await loadWorkspace(data.workspace);
  await runtime.start(extensions);
  port.postMessage({ ready: true, info });
} catch (error) {
  port.postMessage({ fatal: errorFrame(error) });
  await runtime.stop();
  port.close();
}

// -- Private helpers --

function errorFrame(error: unknown): unknown {
  return {
    type: "error",
    code: isFault(error) ? error.code : "runtime",
    message: error instanceof Error ? error.message : String(error),
    details: isFault(error)
      ? error.details
      : error instanceof AggregateError
        ? error.errors.map(errorFrame)
        : null,
  };
}

import { Worker } from "node:worker_threads";

import { z } from "zod";

import { jsonSchema } from "../compat-r1.ts";
import { Fault, isFault } from "../core/json.ts";
import { environmentSchema, invocationSchema } from "./protocol.ts";
import { parseWorkspaceInfo, type WorkspaceInfo, coreVersion } from "./workspace-config.ts";

const socketPathSchema = z.compile(z.string().min(1));
const envelopeSchema = z.compile(
  z.strictObject({ type: z.enum(["/control", "/invoke"]), body: z.unknown() }),
);
const workspacePathSchema = z.compile(z.string());

const socket = socketPathSchema.parse(Bun.argv[2]);

const botlakeSocket = socketPathSchema.parse(Bun.argv[3]);

const members = new Map<string, Member>();

const streams = new Map<
  string,
  { invocationId: string; member: Member; socket: Bun.Socket<Connection> }
>();

const encoder = new TextEncoder();

const frameSchema = z.compile(
  z.object({
    request_id: z.string().optional(),
    invocation_id: z.string().optional(),
    frame: z.string().optional(),
    end: z.boolean().optional(),
    ready: z.boolean().optional(),
    info: z.unknown().optional(),
    stopped: z.boolean().optional(),
    stop_error: z.unknown().optional(),
    fatal: z.unknown().optional(),
  }),
);

const controlSchema = z.compile(
  z.strictObject({
    action: z.enum(["start", "stop", "restart", "status", "member-status", "member-info"]),
    workspace: z.string().optional(),
    env: environmentSchema.default({}),
  }),
);

const errorFrameSchema = z.compile(
  z.object({ code: z.string(), message: z.string(), details: jsonSchema }),
);

interface Member {
  worker: Worker;
  ready: Promise<WorkspaceInfo>;
  stopped: Promise<void>;
  closing: boolean;
  wasReady: boolean;
  stopAcknowledged: boolean;
  stopError?: Error;
}

interface Connection {
  input: string;
  decoder: TextDecoder;
  chunks: Uint8Array[];
  queuedBytes: number;
  offset: number;
  ending: boolean;
  handled: boolean;
  requestId?: string;
}

const server = Bun.listen<Connection>({
  unix: socket,
  socket: {
    open(client) {
      client.data = {
        input: "",
        decoder: new TextDecoder(),
        chunks: [],
        queuedBytes: 0,
        offset: 0,
        ending: false,
        handled: false,
      };
      client.timeout(10);
    },
    data(client, bytes) {
      if (client.data.handled) return;

      client.data.input += client.data.decoder.decode(bytes, { stream: true });
      if (client.data.input.length > 4 * 1024 * 1024) {
        client.terminate();
        return;
      }
      const newline = client.data.input.indexOf("\n");
      if (newline < 0) return;

      client.data.handled = true;
      client.timeout(0);
      void handle(client, client.data.input.slice(0, newline)).catch((error: unknown) => {
        write(client, `${JSON.stringify({ ok: false, error: errorFrame(error) })}\n`, true);
      });
    },
    drain: flush,
    error(client) {
      client.terminate();
    },
    close(client) {
      const id = client.data.requestId;
      if (id === undefined) return;
      const stream = streams.get(id);
      if (stream?.socket !== client) return;
      streams.delete(id);
      stream.member.worker.postMessage({ cancel: stream.invocationId });
    },
  },
});

process.on("SIGTERM", () => {
  void (async () => {
    let failed = false;
    for (const workspace of members.keys()) {
      try {
        await stop(workspace);
      } catch (error) {
        failed = true;
        process.stderr.write(`Workspace shutdown failed: ${String(error)}\n`);
      }
    }
    server.stop(true);
    process.exit(failed ? 1 : 0);
  })();
});

// -- Private helpers --

async function handle(client: Bun.Socket<Connection>, line: string): Promise<void> {
  const envelope = envelopeSchema.parse(JSON.parse(line));

  if (envelope.type === "/control") {
    const control = controlSchema.parse(envelope.body);
    if (control.action === "status") {
      write(
        client,
        `${JSON.stringify({ ok: true, result: { pid: process.pid, coreVersion, memory: process.memoryUsage(), members: [...members.keys()] } })}\n`,
        true,
      );
      return;
    }

    const workspace = workspacePathSchema.parse(control.workspace);
    if (control.action === "member-status" || control.action === "member-info") {
      const member = members.get(workspace);
      if (member === undefined || member.closing)
        throw new Fault("member", "Workspace is not running");
      const info = await member.ready;
      const result = control.action === "member-info" ? info : { ready: true };
      write(client, `${JSON.stringify({ ok: true, result })}\n`, true);
      return;
    }

    if (control.action === "stop" || (control.action === "restart" && members.has(workspace)))
      await stop(workspace);
    if (control.action === "start" || control.action === "restart")
      await start(workspace, control.env);

    write(client, `${JSON.stringify({ ok: true, result: { ready: true } })}\n`, true);
    return;
  }
  const parsed = invocationSchema.parse(envelope.body);
  const member = members.get(parsed.workspace);
  if (member === undefined) throw new Fault("member", "Workspace is not running");
  await member.ready;

  if (streams.has(parsed.request_id)) throw new Fault("request", "Duplicate active request ID");
  const invocationId = crypto.randomUUID();
  client.data.requestId = parsed.request_id;
  streams.set(parsed.request_id, { invocationId, member, socket: client });
  member.worker.postMessage({ ...parsed, invocation_id: invocationId });
}
async function start(workspace: string, env: Record<string, string>): Promise<Member> {
  if (members.has(workspace)) throw new Fault("member", "Workspace is already running");

  const worker = new Worker(new URL("./worker.ts", import.meta.url), {
    workerData: { workspace, botlakeSocket, env },
  });
  const ready = Promise.withResolvers<WorkspaceInfo>();
  const stopped = Promise.withResolvers<void>();
  const member: Member = {
    worker,
    ready: ready.promise,
    stopped: stopped.promise,
    closing: false,
    wasReady: false,
    stopAcknowledged: false,
  };
  members.set(workspace, member);

  const timeout = setTimeout(() => {
    ready.reject(new Error("Workspace startup timed out"));
  }, 15000);
  function failed(error: Error): void {
    ready.reject(error);

    for (const [id, stream] of streams)
      if (stream.member === member) {
        stream.socket.terminate();
        streams.delete(id);
      }
  }
  worker.on("message", (raw: unknown) => {
    const message = frameSchema.parse(raw);
    if (message.ready === true) {
      const info = parseWorkspaceInfo(message.info);
      clearTimeout(timeout);
      member.wasReady = true;
      ready.resolve(info);
    }

    if (message.stopped === true) {
      member.stopAcknowledged = true;
      if (message.stop_error !== undefined)
        member.stopError = new Error(JSON.stringify(message.stop_error));
      stopped.resolve();
    }

    if (message.fatal !== undefined) {
      const failure = errorFrameSchema.parse(message.fatal);
      failed(new Fault(failure.code, failure.message, failure.details));
      void worker.terminate();
    }

    if (message.request_id !== undefined) {
      const stream = streams.get(message.request_id);
      if (stream?.member !== member || stream.invocationId !== message.invocation_id) return;
      if (message.frame !== undefined) write(stream.socket, message.frame);
      if (message.end === true) {
        streams.delete(message.request_id);
        stream.socket.data.ending = true;
        flush(stream.socket);
      }
    }
  });
  worker.on("error", failed);
  worker.on("exit", (code) => {
    clearTimeout(timeout);
    failed(new Error(`Worker exited: ${code}`));

    if (member.closing && !member.stopAcknowledged)
      member.stopError ??= new Error(`Worker exited before shutdown completed: ${code}`);
    stopped.resolve();
    if (members.get(workspace) === member) members.delete(workspace);

    if (!member.closing && member.wasReady) {
      void start(workspace, env).catch((error: unknown) => {
        process.stderr.write(`Workspace restart failed: ${String(error)}\n`);
      });
    }
  });
  try {
    await member.ready;

    return member;
  } catch (error) {
    member.closing = true;
    await worker.terminate();

    if (members.get(workspace) === member) members.delete(workspace);
    throw error;
  }
}

async function stop(workspace: string): Promise<void> {
  const member = members.get(workspace);
  if (member === undefined) throw new Fault("member", "Workspace is not running");

  member.closing = true;
  member.worker.postMessage("stop");
  const timer = setTimeout(() => {
    member.stopError = new Error("Workspace shutdown timed out");
    void member.worker.terminate();
  }, 5000);
  try {
    await member.stopped;
    if (member.stopError !== undefined) throw member.stopError;
  } finally {
    clearTimeout(timer);
    await member.worker.terminate();
    members.delete(workspace);
  }
}

function errorFrame(error: unknown): unknown {
  return {
    type: "error",
    code: isFault(error) ? error.code : "host",
    message: error instanceof Error ? error.message : String(error),
    details: isFault(error) ? error.details : null,
  };
}

function write(client: Bun.Socket<Connection>, frame: string, end = false): void {
  const bytes = encoder.encode(frame);
  // Disconnect a stalled reader instead of accumulating a live stream indefinitely.
  if (client.data.queuedBytes + bytes.byteLength > 16 * 1024 * 1024) {
    client.terminate();
    return;
  }
  client.data.chunks.push(bytes);
  client.data.queuedBytes += bytes.byteLength;
  client.data.ending = end;
  flush(client);
}

function flush(client: Bun.Socket<Connection>): void {
  while (client.data.chunks.length > 0) {
    const chunk = client.data.chunks[0];
    if (chunk === undefined) break;
    const written = client.write(chunk.subarray(client.data.offset));
    if (written < 0) return;
    client.data.queuedBytes -= written;
    client.data.offset += written;
    if (client.data.offset < chunk.byteLength) return;
    client.data.chunks.shift();
    client.data.offset = 0;
  }
  if (client.data.ending) client.end();
}

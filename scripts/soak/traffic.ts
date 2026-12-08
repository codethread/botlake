import { createConnection } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { requestLine, type System } from "../../tests/blackbox/fixtures/system.ts";

const operation = "soak-traffic";
const deadlineMs = 5_000;
const pressureBytes = 2 * 1024 * 1024;
const holdMs = 1_000;
const eof = Symbol("EOF");

// Top-level values without a JSON representation produce undefined.
const stringify: (value: unknown) => string | undefined = JSON.stringify;

function describe(frame: unknown): string {
  if (frame === eof) return "EOF";
  return stringify(frame) ?? "silence";
}

// The busy stream forwards actual after-commit events. The quiet stream subscribes to a
// separate signal, with no timer or polling. Both can return a normal stream terminal.
const extension = `
import { EventEmitter, on } from "node:events";
import { defineEvent, defineOp } from "@botlake/core";
import { z } from "zod";

const tick = defineEvent({
  name: "soak.tick",
  phase: "afterCommit",
  schema: z.strictObject({ seq: z.number().int().positive(), token: z.uuid(), fence: z.boolean() }),
});

export default {
  name: "soak-traffic",
  activate(ctx) {
    const bus = new EventEmitter();
    ctx.registerEvent(tick);
    ctx.on(tick, (event) => { bus.emit("busy", event); });
    ctx.register(defineOp({
      name: ${JSON.stringify(operation)},
      input: z.discriminatedUnion("command", [
        z.strictObject({ command: z.literal("busy"), token: z.uuid() }),
        z.strictObject({ command: z.literal("quiet"), token: z.uuid() }),
        z.strictObject({ command: z.literal("wake"), token: z.uuid() }),
        z.strictObject({ command: z.literal("pressure"), token: z.uuid() }),
        z.strictObject({ command: z.literal("ping"), ...tick.schema.shape }),
      ]),
      output: z.json(),
      stream: true,
      deadline: "unbounded",
      handler(input, _ctx, { signal }) {
        switch (input.command) {
          case "busy":
          case "quiet":
            return watch(input.command, input.token, signal);
          case "wake":
            bus.emit("quiet", { token: input.token, fence: true });
            return { type: "wake-ack", token: input.token };
          case "pressure":
            return input.token.padEnd(${String(pressureBytes)}, "x");
          case "ping": {
            const { seq, token, fence } = input;
            ctx.emit(tick, { seq, token, fence });
            return { type: "pong", seq, token };
          }
        }
      },
    }));

    async function* watch(kind, token, signal) {
      const updates = on(bus, kind, { signal });
      try {
        yield { type: "ready", kind, token };
        for await (const [update] of updates) {
          yield { type: kind === "busy" ? "event" : "woken", ...update };
          if (update.fence) return;
        }
      } finally {
        await updates.return();
      }
    }
  },
};
`;

/** Create and start the steady sibling; do not include it among the chaos targets. */
export async function setupSibling(host: System): Promise<string> {
  const sibling = await host.workspace("sibling", ["./traffic.ts"]);
  await Bun.write(join(sibling, "traffic.ts"), extension);
  await host.botlake(["lake", "start", "--workspace", sibling]);
  return sibling;
}

async function bounded<T>(response: Promise<T>, signal: AbortSignal, label: string): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => {
    reject(new Error(`Sibling ${label} interrupted`, { cause: signal.reason }));
  };
  const timer = setTimeout(() => {
    reject(new Error(`Sibling ${label} exceeded ${String(deadlineMs)} ms`));
  }, deadlineMs);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([response, promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function expectUnary(output: string, result: unknown, label: string): void {
  const prefix = output.slice(0, 256);
  if (!output.endsWith("\n") || output.indexOf("\n") !== output.length - 1)
    throw new Error(`Sibling ${label}: expected exactly one JSONL frame, got ${prefix}`);
  const frame: unknown = JSON.parse(output);
  if (!isDeepStrictEqual(frame, { ok: true, result, content_type: "" }))
    throw new Error(`Sibling ${label}: unexpected unary reply ${prefix}`);
}

async function pausedReply<T>(
  path: string,
  line: string,
  signal: AbortSignal,
  sampleHeld: () => Promise<T>,
) {
  const socket = createConnection({ path, signal });
  socket.pause();
  const reply = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  let size = 0;
  socket.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > pressureBytes + 256) {
      socket.destroy(new Error("Sibling pressure reply exceeds the expected frame budget"));
    } else {
      chunks.push(chunk);
    }
  });
  socket.on("error", reply.reject);
  socket.on("close", () => {
    reply.reject(new Error("Sibling pressure socket closed without EOF"));
  });
  socket.on("end", () => {
    try {
      reply.resolve(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)),
      );
    } catch (error) {
      reply.reject(error);
    }
  });
  try {
    socket.write(line);
    const held = (async () => {
      await Bun.sleep(holdMs);
      signal.throwIfAborted();
      const sample = await sampleHeld();
      socket.resume();
      return sample;
    })();
    return await bounded(Promise.all([held, reply.promise]), signal, "pressure hold and drain");
  } finally {
    socket.destroy();
  }
}

/** Match frames as they arrive, even when no probe is waiting. Never buffer unsolicited frames. */
function watch(path: string, kind: string, signal: AbortSignal, fail: (error: Error) => void) {
  const socket = createConnection({ path, signal });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let partial = "";
  let ended = false;
  let frames: unknown[] = [];
  let received: (() => void) | undefined;

  function fault(message: string, cause?: unknown): void {
    if (!signal.aborted) fail(new Error(`Sibling ${kind}: ${message}`, { cause }));
  }
  function receive(frame: unknown): boolean {
    if (!isDeepStrictEqual(frame, frames[0])) {
      fault(`expected ${describe(frames[0])}, got ${describe(frame)}`);
      return false;
    }
    frames.shift();
    if (frames.length === 0) received?.();
    return true;
  }

  socket.on("data", (chunk: Buffer) => {
    if (signal.aborted) return;
    try {
      partial += decoder.decode(chunk, { stream: true });
      for (let end = partial.indexOf("\n"); end !== -1; end = partial.indexOf("\n")) {
        const frame: unknown = JSON.parse(partial.slice(0, end));
        partial = partial.slice(end + 1);
        if (!receive(frame)) return;
      }
      if (partial.length > 64 * 1024) fault("unterminated wire frame exceeds 64 KiB");
    } catch (error) {
      fault("invalid JSONL response", error);
    }
  });
  socket.on("end", () => {
    ended = true;
    try {
      if (partial + decoder.decode() !== "") fault("partial wire frame before EOF");
      else receive(eof);
    } catch (error) {
      fault("invalid final wire bytes", error);
    }
  });
  socket.on("error", (error) => {
    fault("socket error", error);
  });
  socket.on("close", () => {
    if (!ended) fault("socket closed without EOF");
  });

  return {
    send(line: string) {
      socket.write(line);
    },
    expect(...expected: unknown[]) {
      signal.throwIfAborted();
      if (ended || frames.length > 0) throw new Error(`Sibling ${kind} cannot accept more frames`);
      frames = expected;
      const { promise, resolve } = Promise.withResolvers<void>();
      received = resolve;
      return bounded(promise, signal, `${kind} awaiting ${describe(expected[0])}`);
    },
  };
}

/** Keep the original busy and quiet sockets for the whole soak; never retry or reconnect. */
export async function startTraffic(host: System, sibling: string) {
  const stats = {
    probes: 0,
    pings: 0,
    events: 0,
    pressureBursts: 0,
    quietMs: 0,
    quietCompleted: false,
    busyCompleted: false,
    finalFence: false,
    failure: null as string | null,
  };
  const session = new AbortController();
  const { signal } = session;
  const close = () => {
    session.abort(new Error("Sibling traffic closed"));
  };
  function fail(error: Error): void {
    if (signal.aborted) return;
    stats.failure = error.message;
    session.abort(error);
  }

  const request = (requestId: string, input: object, unary: boolean) =>
    requestLine({
      protocol_version: 1,
      request_id: requestId,
      operation: "invoke",
      workspace: sibling,
      payload: { name: operation, input, ...(unary ? { timeout_ms: deadlineMs } : {}) },
    });
  const socketPath = join(host.home, "botlake.sock");
  const stream = (kind: "busy" | "quiet") => {
    const ids = { protocol_version: 1, request_id: crypto.randomUUID() };
    const token = crypto.randomUUID();
    const connection = watch(socketPath, kind, signal, fail);
    const ready = connection.expect({ ...ids, stream: true }, { type: "ready", kind, token });
    connection.send(request(ids.request_id, { command: kind, token }, false));
    const terminal = { ...ids, done: true, success: true, result: null };
    return { connection, ready, terminal };
  };
  const unary = async (label: string, input: object, result: object) => {
    const line = request(crypto.randomUUID(), input, true);
    expectUnary(await bounded(host.wire(line, false, deadlineMs), signal, label), result, label);
  };
  const checked = async (...tasks: Promise<void>[]) => {
    try {
      await Promise.all(tasks);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
    signal.throwIfAborted();
  };

  const busy = stream("busy");
  const quiet = stream("quiet");
  await checked(busy.ready, quiet.ready);
  const quietSince = performance.now();
  let state: "idle" | "probing" | "finishing" = "idle";

  async function ping(fence: boolean): Promise<void> {
    const seq = stats.events + 1;
    const token = crypto.randomUUID();
    const event = { type: "event", seq, token, fence };
    await checked(
      fence ? busy.connection.expect(event, busy.terminal, eof) : busy.connection.expect(event),
      unary(
        `ping ${String(seq)}`,
        { command: "ping", seq, token, fence },
        { type: "pong", seq, token },
      ),
    );
    stats.events++;
    stats.pings++;
  }

  function enter(next: "probing" | "finishing"): void {
    signal.throwIfAborted();
    if (state !== "idle") throw new Error(`Sibling cannot start ${next} while ${state}`);
    state = next;
  }

  return {
    stats,
    close,
    async probe() {
      enter("probing");
      await ping(false);
      stats.probes++;
      state = "idle";
    },
    async pressure<T>(sampleHeld: () => Promise<T>): Promise<T> {
      signal.throwIfAborted();
      const token = crypto.randomUUID();
      const line = request(crypto.randomUUID(), { command: "pressure", token }, true);
      const [sample, output] = await pausedReply(socketPath, line, signal, sampleHeld);
      expectUnary(output, token.padEnd(pressureBytes, "x"), "pressure");
      stats.pressureBursts++;
      return sample;
    },
    async finish() {
      enter("finishing");
      stats.quietMs = Math.round(performance.now() - quietSince);
      const token = crypto.randomUUID();
      await checked(
        quiet.connection.expect({ type: "woken", token, fence: true }, quiet.terminal, eof),
        unary("wake", { command: "wake", token }, { type: "wake-ack", token }),
      );
      stats.quietCompleted = true;
      // Fence after the quiet completion so the busy stream proves delivery through teardown.
      await ping(true);
      stats.finalFence = true;
      stats.busyCompleted = true;
    },
  };
}

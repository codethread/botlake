import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import type { Host } from "./trace.ts";

const runnerEvent = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("activate"), generation: z.string() }),
  z.looseObject({ kind: z.literal("drain"), generation: z.string() }),
  z.strictObject({ kind: z.literal("stop-reply-sent"), generation: z.string() }),
  z.strictObject({ kind: z.literal("quiet-closed"), beforeNextFrame: z.boolean() }),
  z.strictObject({ kind: z.literal("redirect-followup"), method: z.literal("GET") }),
  z.strictObject({
    kind: z.literal("post"),
    op: z.string(),
    method: z.string(),
    path: z.string(),
    body: z.string(),
  }),
]);
type RunnerEvent = z.infer<typeof runnerEvent>;

export type Reply = { frames: string[]; close: "eof" };

export const timeout = 8000;
export const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function until<T>(
  label: string,
  read: () => T | null | undefined | Promise<T | null | undefined>,
): Promise<T> {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined && value !== null) return value;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export function open(
  home: string,
  operation: string,
  request_id: string,
  workspace?: string,
  payload?: string,
  timeoutMs = timeout,
) {
  const envelope = JSON.stringify({ protocol_version: 1, request_id, operation, workspace });
  const bytes = payload === undefined ? envelope : `${envelope.slice(0, -1)},"payload":${payload}}`;
  const socket = createConnection({ path: join(home, "botlake.sock") });
  const done = Promise.withResolvers<Reply>();
  const closed = Promise.withResolvers<void>();
  // An overlapping request may finish or fail before its scheduler awaits the reply.
  void done.promise.catch(() => {});
  void closed.promise.catch(() => {});
  const chunks: Buffer[] = [];
  let lineCount = 0;
  let ended = false;
  let callerClosed = false;
  let failure: Error | undefined;
  const checkFailure = () => {
    if (failure !== undefined) throw failure;
  };
  const raw = () => utf8.decode(Buffer.concat(chunks));
  const frames = () => raw().match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const watchdog = setTimeout(() => {
    const error = new Error(`${request_id} socket timed out`);
    failure = error;
    done.reject(error);
    closed.reject(error);
    socket.destroy();
  }, timeoutMs);
  socket.once("close", () => {
    clearTimeout(watchdog);
    if (!ended) {
      if (callerClosed) done.reject(new Error(`${request_id} closed by the caller`));
      else {
        failure ??= new Error(`${request_id} closed without EOF`);
        done.reject(failure);
      }
    }
    closed.resolve();
  });
  socket.on("connect", () => {
    socket.write(`${bytes}\n`);
  });
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    for (const byte of chunk) if (byte === 10) lineCount++;
  });
  socket.on("error", (error) => {
    failure = error;
    done.reject(error);
  });
  socket.on("end", () => {
    // Bun can emit end in response to our own destroy. Only a peer EOF settles reply.
    if (callerClosed) return;
    ended = true;
    try {
      done.resolve({ frames: frames(), close: "eof" });
    } catch (error) {
      done.reject(error);
    } finally {
      socket.destroy();
    }
  });
  return {
    reply: done.promise,
    async disconnect() {
      checkFailure();
      assert.ok(!ended && !socket.destroyed, `${request_id} closed before caller disconnect`);
      callerClosed = true;
      socket.destroy();
      await closed.promise;
      checkFailure();
      return { frames: frames(), close: "caller" };
    },
    waitForLines: (count: number) =>
      until(`${count} frames from ${request_id}`, () => {
        checkFailure();
        if (lineCount >= count) return true;
        if (ended) throw new Error(`${request_id} reached EOF with only: ${raw()}`);
        return null;
      }),
  };
}

export function call(home: string, operation: string, workspace?: string): Promise<Reply> {
  const options =
    operation === "lake-start" || operation === "lake-stop" || operation === "lake-restart"
      ? '{"env":{}}'
      : undefined;
  return open(home, operation, operation, workspace, options).reply;
}

export function invoke(host: Host, workspace: string, name: string) {
  return open(host.home, "invoke", name, workspace, JSON.stringify({ name }));
}

export async function runnerPid(home: string, name: string): Promise<number> {
  const reply = await call(home, "lake-status", name);
  assert.ok(isOk(reply), `Could not get runner PID for ${name}: ${JSON.stringify(reply)}`);
  const status = z.object({ result: z.object({ pid: z.number().int().positive() }) });
  return status.parse(JSON.parse(reply.frames.join(""))).result.pid;
}

/** Signal zero checks a fixture runner PID without sending a signal. */
export function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
    throw error;
  }
}

export function isOk(reply: Reply): boolean {
  assert.equal(reply.frames.length, 1);
  const frame = reply.frames[0];
  assert.ok(frame !== undefined);
  return z.object({ ok: z.boolean() }).parse(JSON.parse(frame)).ok;
}

export async function start(home: string, workspace: string): Promise<Reply> {
  const reply = await call(home, "lake-start", workspace);
  assert.ok(isOk(reply), `Could not start ${workspace}: ${JSON.stringify(reply)}`);
  return reply;
}

export async function createLake(
  host: Host,
  folder: string,
  { name = folder, wireVersion = 1, failCleanup = false } = {},
): Promise<string> {
  const path = join(host.dir, folder);
  const runtime = join(path, ".botlake/node_modules/@botlake/core/src/runtime");
  await mkdir(runtime, { recursive: true });
  await copyFile(join(import.meta.dir, "lifecycle-runner.ts"), join(runtime, "runner.ts"));
  await writeFile(join(path, "scenario.json"), JSON.stringify({ name, wireVersion, failCleanup }));
  return path;
}

export async function events(path: string): Promise<RunnerEvent[]> {
  const file = Bun.file(join(path, "events.jsonl"));
  if (!(await file.exists())) return [];
  return (await file.text())
    .trimEnd()
    .split("\n")
    .map((line) => runnerEvent.parse(JSON.parse(line)));
}

export function posts(journal: RunnerEvent[]) {
  return journal.filter((event) => event.kind === "post");
}

export function controls(journal: RunnerEvent[]) {
  return journal.filter((event) => event.kind === "activate" || event.kind === "drain");
}

export function release(path: string) {
  return writeFile(join(path, "release"), "release\n");
}

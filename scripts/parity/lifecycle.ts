import assert from "node:assert/strict";
import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import type { Host, Trace } from "./trace.ts";

const runnerEvent = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.enum(["activate", "drain"]), generation: z.string() }),
  z.strictObject({
    kind: z.literal("post"),
    op: z.string(),
    method: z.string(),
    path: z.string(),
    body: z.string(),
  }),
]);
type RunnerEvent = z.infer<typeof runnerEvent>;

type Reply = { frames: string[]; close: "eof" };

const timeout = 8000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function until<T>(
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

function open(
  home: string,
  operation: string,
  request_id: string,
  workspace?: string,
  payload?: string,
) {
  const envelope = JSON.stringify({ protocol_version: 1, request_id, operation, workspace });
  const bytes = payload === undefined ? envelope : `${envelope.slice(0, -1)},"payload":${payload}}`;
  const socket = createConnection({ path: join(home, "botlake.sock") });
  const done = Promise.withResolvers<Reply>();
  // An overlapping request may finish or fail before its scheduler awaits the reply.
  void done.promise.catch(() => {});
  const chunks: Buffer[] = [];
  let lineCount = 0;
  let ended = false;
  let failure: Error | undefined;
  const raw = () => utf8.decode(Buffer.concat(chunks));
  socket.setTimeout(timeout, () => {
    socket.destroy(new Error(`${request_id} socket timed out`));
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
    ended = true;
    try {
      done.resolve({ frames: raw().match(/[^\n]*\n|[^\n]+$/gu) ?? [], close: "eof" });
    } catch (error) {
      done.reject(error);
    } finally {
      socket.destroy();
    }
  });
  return {
    reply: done.promise,
    waitForLines: (count: number) =>
      until(`${count} frames from ${request_id}`, () => {
        if (failure !== undefined) throw failure;
        if (lineCount >= count) return true;
        if (ended) throw new Error(`${request_id} reached EOF with only: ${raw()}`);
        return null;
      }),
  };
}

function call(home: string, operation: string, workspace?: string): Promise<Reply> {
  const options =
    operation === "lake-start" || operation === "lake-stop" || operation === "lake-restart"
      ? '{"env":{}}'
      : undefined;
  return open(home, operation, operation, workspace, options).reply;
}

function invoke(host: Host, workspace: string, name: string) {
  return open(host.home, "invoke", name, workspace, JSON.stringify({ name }));
}

function isOk(reply: Reply): boolean {
  assert.equal(reply.frames.length, 1);
  const frame = reply.frames[0];
  assert.ok(frame !== undefined);
  return z.object({ ok: z.boolean() }).parse(JSON.parse(frame)).ok;
}

async function start(home: string, workspace: string): Promise<Reply> {
  const reply = await call(home, "lake-start", workspace);
  assert.ok(isOk(reply), `Could not start ${workspace}: ${JSON.stringify(reply)}`);
  return reply;
}

async function createLake(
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

async function events(path: string): Promise<RunnerEvent[]> {
  const file = Bun.file(join(path, "events.jsonl"));
  if (!(await file.exists())) return [];
  return (await file.text())
    .trimEnd()
    .split("\n")
    .map((line) => runnerEvent.parse(JSON.parse(line)));
}

function posts(journal: RunnerEvent[]) {
  return journal.filter((event) => event.kind === "post");
}

function controls(journal: RunnerEvent[]) {
  return journal.filter((event) => event.kind !== "post");
}

function release(path: string) {
  return writeFile(join(path, "release"), "release\n");
}

const relayCases = [
  "unary-result",
  "stream",
  "lake-error-before-opener",
  "lake-error-after-opener",
  "non-200-reply",
  "relay-unknown-field",
  "relay-trailing-value",
  "relay-wrong-id",
  "relay-no-opener",
  "relay-duplicate-opener",
  "relay-omitted-item",
];

async function relay(host: Host, trace: Trace) {
  const lake = await createLake(host, "relay");
  await start(host.home, lake);
  for (const name of relayCases) trace.add(name, await invoke(host, "relay", name).reply);

  const request_id = "invocation-payload";
  // The final, escaped spelling of workspace must win even over a different request envelope
  // workspace. Neither spelling of any injected field may survive as an extra POST member.
  const payload = String.raw`{"workspace":"unreachable", "work\u0073pace":"relay", "request_id":"stale", "requ\u0065st_id":"stale-again", "generation":"stale", "gener\u0061tion":"stale-again", "invocation_id":"stale", "invoc\u0061tion_id":"stale-again", "name":"invocation-payload", "input":9007199254740993}`;
  const reply = await open(host.home, "invoke", request_id, "wrong-envelope-workspace", payload)
    .reply;
  const journal = await events(lake);
  const received = posts(journal).filter((event) => event.op === request_id);
  assert.equal(
    received.length,
    1,
    `Expected one invocation-payload POST, got ${received.length}: ${JSON.stringify(reply)}`,
  );
  const observed = received[0];
  assert.ok(observed !== undefined);
  // This fixture POST is flat. Capture key occurrences and the integer token before JSON.parse
  // can collapse duplicates or round the number.
  const keys = Array.from(observed.body.matchAll(/("(?:[^"\\]|\\.)*")\s*:/gu), ([, key]) => {
    assert.ok(key !== undefined);
    return z.string().parse(JSON.parse(key));
  }).toSorted();
  const input = /"input"\s*:\s*(-?\d+)(?=\s*[,}])/u.exec(observed.body)?.[1];
  assert.ok(input !== undefined, `Missing integer input token: ${observed.body}`);
  const post = { ...z.record(z.string(), z.json()).parse(JSON.parse(observed.body)), input };
  trace.add(request_id, {
    ...reply,
    request_id,
    method: observed.method,
    path: observed.path,
    ...trace.coordinates({
      activation: controls(journal),
      routes: posts(journal).map((event) =>
        z
          .object({
            generation: z.string(),
            invocation_id: z.string(),
            request_id: z.string(),
            workspace: z.string(),
          })
          .parse(JSON.parse(event.body)),
      ),
      post,
    }),
    postKeys: keys,
  });
}

async function drain(host: Host, trace: Trace, reason: "stop" | "restart") {
  const name = `${reason}-drain`;
  const lake = await createLake(host, name);
  await start(host.home, lake);
  const before = await call(host.home, "lake-status", name);
  try {
    // Submit calls in a fixed order and wait at the runner interface for each one. No guessed
    // delay between starting the drain and probing closed admission.
    async function admitted(op: string) {
      const invocation = invoke(host, name, op);
      await until(`${op} POST`, async () =>
        posts(await events(lake)).some((event) => event.op === op) ? true : undefined,
      );
      return invocation;
    }
    const held = await admitted("held-unary");
    const complete = await admitted("complete-during-drain");
    const stream = await admitted("held-stream");
    await stream.waitForLines(2);
    const late = await admitted("late-opener");
    const action = call(host.home, `lake-${reason}`, name);
    await until(`${reason} drain control`, async () =>
      controls(await events(lake)).find((event) => event.kind === "drain"),
    );
    const notAdmitted = await invoke(host, name, "new-during-drain").reply;
    const [interruptedStream, openerDuringDrain] = await Promise.all([stream.reply, late.reply]);
    await release(lake);
    const [actionReply, uncertain, completed] = await Promise.all([
      action,
      held.reply,
      complete.reply,
    ]);
    const after = await call(host.home, "lake-status", name);
    const journal = await events(lake);
    // Opener and items are opaque bytes. Only the known lifecycle failure carries the path.
    function failure(reply: Reply, index: number) {
      return {
        ...reply,
        frames: reply.frames.map((line, i) => (i === index ? trace.paths(line) : line)),
      };
    }
    trace.add(name, {
      ...trace.coordinates({ before, control: controls(journal), action: actionReply, after }),
      postedOperations: posts(journal).map((event) => event.op),
      notAdmitted: failure(notAdmitted, 0),
      uncertain: failure(uncertain, 0),
      completed,
      interruptedStream: failure(interruptedStream, 2),
      openerDuringDrain: failure(openerDuringDrain, 1),
    });
  } finally {
    await release(lake);
  }
}

async function crash(host: Host, trace: Trace) {
  const lake = await createLake(host, "crash");
  await start(host.home, lake);
  const before = await call(host.home, "lake-status", "crash");
  const stream = invoke(host, "crash", "lake-death-mid-stream");
  try {
    await stream.waitForLines(2);
  } finally {
    await release(lake);
  }
  const reply = await stream.reply;
  await until("replacement activate", async () => controls(await events(lake)).at(1));
  await until("replacement publication", async () => {
    return isOk(await call(host.home, "lake-resolve", "crash")) ? true : null;
  });
  const after = await call(host.home, "lake-status", "crash");
  const replacementReply = await invoke(host, "crash", "ping").reply;
  const journal = await events(lake);
  trace.add("lake-death-mid-stream", {
    ...reply,
    ...trace.coordinates({ before, after, control: controls(journal) }),
    replacementReply,
    postedOperations: posts(journal).map((event) => event.op),
  });
}

async function rejectedStarts(host: Host, trace: Trace) {
  const owner = await createLake(host, "owner");
  await start(host.home, owner);
  const duplicate = await createLake(host, "duplicate", { name: "owner" });
  trace.add(
    "duplicate-name",
    trace.coordinates({
      ...(await call(host.home, "lake-start", duplicate)),
      control: controls(await events(duplicate)),
      members: await call(host.home, "lake-list"),
    }),
  );

  const incompatible = await createLake(host, "incompatible", { wireVersion: 2 });
  const rejected = await call(host.home, "lake-start", incompatible);
  const before = controls(await events(incompatible));
  const resolved = await call(host.home, "lake-resolve", "incompatible");
  // Retry the same directory with the correct version; a failed prepare must release the lease.
  await writeFile(
    join(incompatible, "scenario.json"),
    JSON.stringify({ name: "incompatible", wireVersion: 1, failCleanup: false }),
  );
  trace.add(
    "incompatible-lake-wire-version",
    trace.coordinates({
      ...rejected,
      control: before,
      resolved,
      retry: await start(host.home, incompatible),
    }),
  );

  const otherHome = join(host.dir, "other");
  await mkdir(otherHome);
  const other = await host.startSupervisor({ ...host.env, BL_HOME: otherHome });
  try {
    const alias = join(host.dir, "owner-alias");
    await symlink(owner, alias);
    const contested = await call(otherHome, "lake-start", alias);
    const members = await call(otherHome, "lake-list");
    const released = await call(host.home, "lake-stop", owner);
    const acquired = await start(otherHome, alias);
    trace.add(
      "lease-already-owned",
      trace.coordinates({ ...contested, members, released, acquired }),
    );
  } finally {
    await other.stop();
  }
}

async function cleanupFailure(host: Host, trace: Trace) {
  const lake = await createLake(host, "cleanup", { failCleanup: true });
  await start(host.home, lake);
  const child = Bun.spawn([host.adminBin, "lake", "stop", "--workspace", lake], {
    env: { ...host.env, BL_ERROR_FORMAT: "plain" },
    cwd: host.dir,
    signal: AbortSignal.timeout(timeout),
    stdout: "pipe",
    stderr: "pipe",
  });
  async function collect() {
    try {
      return await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
        child.exited,
      ]);
    } finally {
      await release(lake);
    }
  }
  const [stdout, stderr] = await collect();
  trace.add("stop-cleanup-failure", {
    stdout: utf8.decode(stdout),
    stderr: utf8.decode(stderr),
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    ...trace.coordinates({ control: controls(await events(lake)) }),
    resolved: await call(host.home, "lake-resolve", "cleanup"),
  });
}

export async function capture(host: Host, trace: Trace): Promise<void> {
  await relay(host, trace);
  await drain(host, trace, "stop");
  await drain(host, trace, "restart");
  await crash(host, trace);
  await rejectedStarts(host, trace);
  await cleanupFailure(host, trace);
}

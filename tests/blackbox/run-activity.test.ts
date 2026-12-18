import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Fault,
  Runtime,
  ManualClock,
  isFault,
  q,
  sql,
  type Invocation,
  type Processes,
  type ProcessFact,
} from "@botlake/core";
import {
  agentAttributes,
  agents,
  resolveSessionContext,
  runActivityRelations,
} from "@botlake/extension-agents";
import { configureFlags } from "@botlake/extension-flags";
import { identity, identityAttributes } from "@botlake/extension-identity";
import { work } from "@botlake/extension-work";
import { workAgents } from "@botlake/extension-work-agents";
import {
  sessionIdentity,
  type NativeEvent,
  type RunUsage,
  type registrationSchema,
} from "@botlake/native-session";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

const detail = z.object({
  sequence: z.number(),
  kind: z.string(),
  callId: z.string().nullable(),
  role: z.string().nullable(),
  summary: z.string(),
  truncated: z.boolean(),
  turnId: z.string().nullable(),
  outcome: z.string().nullable(),
});
const header = z.object({
  id: z.string(),
  run: z.string(),
  sessionId: z.string().nullable(),
  sessionPath: z.string().nullable(),
  endedAt: z.number().nullable(),
  expiredAt: z.number().nullable(),
  eventCount: z.number(),
});
const page = z.object({
  stream: header,
  events: z.array(detail),
  nextCursor: z.number().nullable(),
});
const peek = z.object({
  stream: header,
  outstandingTools: z.array(detail),
  recent: z.array(detail),
  latestUsage: z.unknown(),
});
const binding = z.object({ identity: z.string(), runId: z.string(), nodeId: z.string() });
const processes: Processes = {
  listOwned: async () => [],
  launch: unavailable,
  get: unavailable,
  cancel: unavailable,
  acknowledge: unavailable,
};

async function unavailable(): Promise<never> {
  throw new Error("No processes in this native session fixture");
}

test("native metadata producers preserve value, clear and omission semantics on one identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-native-metadata-"));
  const runtime = new Runtime({ database: join(dir, "lake.sqlite"), processes });
  try {
    await runtime.start([identity(), configureFlags([]), agents()]);
    const session = { provider: "pi" as const, nativeSessionId: "metadata-session", cwd: dir };
    const startup = binding.pick({ identity: true, nodeId: true }).parse(
      await runtime.invoke("identity", {
        command: "startup",
        provider: session.provider,
        nativeSessionId: session.nativeSessionId,
        agentSeat: "startup-seat",
        model: "startup-model",
        thinkingLevel: "startup-effort",
      }),
    );
    const produced = binding.parse(
      await runtime.invoke("agent", {
        command: "native",
        ...session,
        event: "metadata",
        audience: "unknown",
        capabilities: ["model", "effort"],
        agentSeat: "reported-seat",
        model: "reported-model",
        thinkingLevel: "reported-effort",
      }),
    );
    expect(produced).toMatchObject(startup);
    const shown = z
      .object({ attributes: z.record(z.string(), z.unknown()) })
      .parse(await runtime.invoke("identity", { command: "show", identity: startup.identity }));
    expect(shown.attributes).toMatchObject({
      [identityAttributes.agentSeat]: "reported-seat",
      [identityAttributes.model]: "reported-model",
      [identityAttributes.thinkingLevel]: "reported-effort",
    });

    await runtime.invoke("agent", {
      command: "native",
      ...session,
      event: "metadata",
      audience: "unknown",
      capabilities: ["model", "effort"],
      agentSeat: null,
      model: null,
      thinkingLevel: null,
    });
    await runtime.invoke("agent", {
      command: "native",
      ...session,
      event: "metadata",
      audience: "unknown",
      capabilities: ["model", "effort"],
    });

    const final = z
      .object({ attributes: z.record(z.string(), z.unknown()) })
      .parse(await runtime.invoke("identity", { command: "show", identity: startup.identity }));
    expect(final.attributes[identityAttributes.agentSeat]).toBeUndefined();
    expect(final.attributes[identityAttributes.model]).toBeUndefined();
    expect(final.attributes[identityAttributes.thinkingLevel]).toBeUndefined();
    const invocation = {
      identity: startup.identity,
      signal: new AbortController().signal,
      requestId: "metadata-semantics",
      deadline: null,
      cwd: dir,
      terminal: { isTTY: false, columns: null },
      output: { format: "json", text: (value: string) => value },
    } satisfies Invocation;
    expect(resolveSessionContext(runtime.context, invocation)).toMatchObject({
      model: null,
      seat: null,
      effort: null,
    });
    const identities = z
      .object({ identities: z.array(z.object({ identity: z.string() })), total: z.number() })
      .parse(await runtime.invoke("identity", { command: "list", limit: 20, offset: 0 }));
    expect(identities.total).toBe(1);
    expect(identities.identities).toEqual([{ identity: startup.identity }]);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Activity public reads keep pairing, search, time windows and numeric totals independent of day files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-activity-"));
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1, 12);
  const clock = new ManualClock(start);
  const database = join(dir, "lake.sqlite");
  let runtime = new Runtime({ database, clock, processes });
  const open = async (detailMs = 90 * day, removal = false) => {
    await runtime.start([identity(), work(), agents({ activity: { detailMs, removal } })]);
  };
  const inspect = (operation: string, args: object = {}) =>
    runtime.invoke("agent", { command: "activity", operation, ...args });
  const native = (
    event: string,
    activity: object[] = [],
    capture?: { version: number; id: string; observedAt: number },
  ) =>
    runtime.invoke("agent", {
      command: "native",
      provider: "pi",
      nativeSessionId: "event-session",
      cwd: dir,
      sessionPath: "/native/session.jsonl",
      audience: "agent",
      model: "fixture-model",
      event,
      activity,
      capture: capture ?? { version: 1, id: crypto.randomUUID(), observedAt: clock.now() },
    });
  const offered = (value: string) => ({
    summary: "",
    truncated: value.length > 2048,
    text: {
      kind: "whole",
      value,
      offeredBytes: Buffer.byteLength(value),
      capturedBytes: Buffer.byteLength(value),
    },
  });
  const startCall = (callId: string, value: string) => ({
    kind: "tool-started",
    callId,
    tool: "shell",
    ...offered(value),
  });
  const endCall = (callId: string, value: string) => ({
    kind: "tool-ended",
    callId,
    tool: "shell",
    outcome: "failed",
    ...offered(value),
  });
  try {
    await open();
    const registered = binding.parse(await native("session-start"));
    const incident = `${"unicode λ ".repeat(600)} error-receipt TASK-SENTINEL at VPN access`;
    await native("metadata", [
      startCall("left", "left call"),
      startCall("right", "right call"),
      startCall("open", "no ending"),
    ]);
    const replay = { version: 1, id: crypto.randomUUID(), observedAt: clock.now() };
    await native("metadata", [endCall("right", incident), endCall("left", incident)], replay);
    await native("metadata", [endCall("right", incident), endCall("left", incident)], replay);
    const status = z.object({ queued: z.number() });
    await waitUntil(async () => status.parse(await inspect("status")).queued === 0);
    const full = page.parse(await inspect("list", { id: registered.runId }));
    expect(full.events.map(({ callId }) => callId)).toEqual([
      null,
      "left",
      "right",
      "open",
      "right",
      "left",
    ]);
    const [session, left, right, openCall, failed, same] = full.events;
    if (
      session === undefined ||
      left === undefined ||
      right === undefined ||
      openCall === undefined ||
      failed === undefined ||
      same === undefined
    )
      throw new Error("Incomplete incident fixture");
    expect(await inspect("show", { event: failed.sequence, around: 2 })).toMatchObject({
      status: "found",
      event: { sequence: failed.sequence, text: { state: "stored", field: "error" } },
      paired: { sequence: right.sequence },
      body: null,
      stream: { sessionPath: "/native/session.jsonl", audience: "agent" },
      neighbors: [
        { sequence: right.sequence },
        { sequence: openCall.sequence },
        { sequence: same.sequence },
      ],
    });
    expect(await inspect("show", { event: openCall.sequence })).toMatchObject({ paired: null });
    const bodyPage = z.object({
      body: z.object({
        nextOffset: z.number().nullable(),
        parts: z.array(z.object({ text: z.string() })),
      }),
    });
    let recovered = "";
    let offset: number | null = 0;
    do {
      const { body } = bodyPage.parse(
        await inspect("show", { event: failed.sequence, maxBytes: 511, offset }),
      );
      recovered += body.parts.map(({ text }) => text).join("");
      offset = body.nextOffset;
    } while (offset !== null);
    expect(recovered).toBe(incident);
    const scan = await inspect("search", {
      id: full.stream.id,
      query: "error-receipt",
      field: "error",
      limit: 1,
    });
    expect(scan).toMatchObject({
      complete: false,
      nextCursor: failed.sequence,
      events: [{ sequence: failed.sequence }],
    });
    expect(
      await inspect("search", {
        run: registered.runId,
        query: "VPN access",
        after: failed.sequence,
      }),
    ).toMatchObject({
      complete: true,
      nextCursor: null,
      events: [{ sequence: same.sequence, source: { run: registered.runId, audience: "agent" } }],
    });
    expect(await inspect("peek", { id: registered.runId })).toMatchObject({
      outstandingTools: [{ summary: "no ending" }],
      moreRecent: true,
    });
    const raw = runtime.graph.db.query(sql`PRAGMA table_info(run_activity_events)`).values();
    expect(raw.some((columns) => columns[1] === "summary")).toBe(false);
    expect(
      runtime.graph.db
        .query(sql`SELECT 1 FROM sqlite_schema WHERE name LIKE 'run_activity_search%'`)
        .all(),
    ).toEqual([]);
    expect(await Bun.file(database).text()).not.toContain("TASK-SENTINEL");

    const readTotals = () => inspect("totals", { run: registered.runId });
    const beforeFault = await readTotals();
    const textDir = `${database}.text`;
    await rename(textDir, `${textDir}.hidden`);
    await writeFile(textDir, "fixture blocker");
    expect(await readTotals()).toEqual(beforeFault);
    expect(await inspect("show", { event: failed.sequence })).toMatchObject({
      event: { summary: "", text: { state: "unavailable" } },
    });
    expect(await runtime.invoke("work", { command: "list" })).toMatchObject({ total: 0 });
    expect(await inspect("redact", { events: [failed.sequence] })).toMatchObject({
      outcomes: [{ event: failed.sequence, outcome: "hidden-erase-pending" }],
    });
    await rm(textDir);
    await rename(`${textDir}.hidden`, textDir);
    expect(await inspect("show", { event: failed.sequence, maxBytes: 4096 })).toMatchObject({
      event: { summary: "", text: { state: "redacted" } },
      body: null,
    });
    expect(await inspect("show", { event: same.sequence })).toMatchObject({
      event: { text: { state: "stored" } },
    });
    const redactedTotals = await readTotals();
    expect(redactedTotals).not.toEqual(beforeFault);

    clock.advance(start + 8 * day);
    expect(await inspect("list")).toMatchObject({ events: [] });
    expect(await inspect("list", { run: registered.runId })).toMatchObject({
      events: [
        { sequence: session.sequence },
        { sequence: left.sequence },
        { sequence: right.sequence },
        { sequence: openCall.sequence },
        { sequence: failed.sequence },
        { sequence: same.sequence },
      ],
    });
    clock.advance(start + 89 * day);
    expect(await inspect("show", { event: same.sequence })).toMatchObject({
      event: { text: { state: "stored" } },
    });
    clock.advance(start + 90 * day);
    expect(await inspect("show", { event: same.sequence, maxBytes: 4096 })).toMatchObject({
      event: { text: { state: "expired" } },
      body: null,
    });
    expect(await readTotals()).toEqual(redactedTotals);
    expect(
      runtime.graph.edge(full.stream.id, registered.runId, runActivityRelations.run),
    ).not.toBeNull();
    await runtime.stop();
    runtime = new Runtime({ database, clock, processes });
    await open(120 * day);
    expect(await inspect("show", { event: same.sequence })).toMatchObject({
      event: { text: { state: "expired" } },
    });
    await runtime.stop();
    clock.advance(start + 91 * day);
    runtime = new Runtime({ database, clock, processes });
    await open(90 * day, true);
    await waitUntil(
      async () =>
        z.object({ status: z.string() }).parse(await inspect("show", { event: same.sequence }))
          .status === "no-longer-retained",
    );
    expect(await inspect("show", { event: same.sequence + 100 })).toEqual({ status: "unknown" });
    expect(await readTotals()).toEqual(redactedTotals);
    await native("metadata", [endCall("right", incident)], replay);
    expect(await inspect("status")).toMatchObject({ lateRefusals: 1 });
    expect(runtime.errors).toEqual([]);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);

test("a task ID discovers every served invocation on days 8 and 89", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-task-activity-"));
  const start = Date.UTC(2026, 0, 1);
  const day = 86_400_000;
  const clock = new ManualClock(start);
  const facts = new Map<string, ProcessFact>();
  const stdout = join(dir, "stdout");
  const stderr = join(dir, "stderr");
  await Bun.write(stdout, "");
  await Bun.write(stderr, "synthetic result");
  const custody: Processes = {
    listOwned: async () => [...facts.values()],
    launch: async ({ owner, key }) => {
      const fact = {
        owner,
        key,
        handle: key,
        phase: "running",
        output: { stdout_ref: stdout, stderr_ref: stderr },
      } as const;
      facts.set(key, fact);
      return fact;
    },
    get: unavailable,
    cancel: unavailable,
    acknowledge: unavailable,
  };
  const runtime = new Runtime({ database: join(dir, "world.db"), clock, processes: custody });
  const op = (record: object) => runtime.invoke("agent", record);
  try {
    await runtime.start([identity(), work({ repos: ["fixture-repo"] }), agents()]);
    const id = z.object({ id: z.string() });
    const task = id.parse(
      await runtime.invoke("work", {
        command: "create",
        purpose: "implementation",
        title: "Synthetic investigation",
        by: "fixture",
        repos: ["fixture-repo"],
      }),
    ).id;
    const runs = [];
    for (const label of ["first", "second"]) {
      const runId = id.parse(
        await op({ command: "start", seat: "pi", cwd: dir, prompt: "synthetic", target: task }),
      ).id;
      await op({ command: "reconcile" });
      const invocation = z
        .string()
        .parse(runtime.graph.show(runId).attributes[agentAttributes.invocation]);
      await op({
        command: "native",
        provider: "pi",
        nativeSessionId: label,
        runId,
        invocation,
        event: "metadata",
        cwd: dir,
        capture: {
          version: 1,
          id: crypto.randomUUID(),
          observedAt: label === "first" ? start - 3_600_000 : start,
        },
        activity: [
          {
            kind: "message",
            role: "assistant",
            summary: "",
            text: {
              kind: "whole",
              value: `synthetic ${label}`,
              offeredBytes: 10 + label.length,
              capturedBytes: 10 + label.length,
            },
          },
        ],
      });
      runs.push(runId);
      if (label === "first") {
        const key = `${runId}/${invocation}`;
        const fact = facts.get(key);
        if (fact === undefined) throw new Error("First fixture run did not launch");
        facts.set(key, { ...fact, phase: "terminal", exit: { code: 1, signal: null } });
        await op({ command: "reconcile" });
      }
    }
    await waitUntil(
      async () =>
        z
          .object({ queued: z.number() })
          .parse(await op({ command: "activity", operation: "status" })).queued === 0,
    );
    for (const age of [8, 89]) {
      clock.advance(start + age * day);
      const list = await op({ command: "activity", operation: "list", task, field: "message" });
      expect(list).toMatchObject({
        stream: null,
        nextCursor: null,
        events: [
          { summary: "synthetic first", source: { run: runs[0], audience: "agent" } },
          { summary: "synthetic second", source: { run: runs[1], audience: "agent" } },
        ],
      });
      const events = z.object({ events: z.array(detail) }).parse(list).events;
      for (const { sequence } of events)
        expect(await op({ command: "activity", operation: "show", event: sequence })).toMatchObject(
          { stream: { tasks: [task], repo: "fixture-repo" }, event: { text: { state: "stored" } } },
        );
      const buckets = z
        .object({
          events: z.array(
            z.object({
              run: z.string(),
              repo: z.string(),
              tasks: z.array(z.string()),
              events: z.number(),
            }),
          ),
        })
        .parse(await op({ command: "activity", operation: "totals", task })).events;
      expect(buckets).toEqual(
        runs.map((run) => ({ run, tasks: [task], repo: "fixture-repo", events: 1 })),
      );
      const streams = runtime.graph.db
        .query<{ started_at: number; last_observed_at: number }, [string]>(sql`
        SELECT started_at, last_observed_at FROM run_activity WHERE run_id = ?
      `)
        .all(runs[0] ?? "");
      expect(streams).toEqual([{ started_at: start - 3_600_000, last_observed_at: start }]);
    }
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("Activity fixture did not settle");
}

testExternalSession(
  "removes standalone empty history on shutdown",
  async ({ runtime, native, list }) => {
    const { identity: actor, nodeId, runId } = await native("session-start");
    const { stream, events } = await list(runId);
    const handles = () =>
      runtime.graph.count({ where: q.inArray("id", [runId, nodeId, stream.id]) });
    expect(handles()).toBe(3);
    expect(await runtime.invoke("identity", { command: "show", identity: actor })).toMatchObject({
      id: nodeId,
    });
    expect(stream.endedAt).toBeNull();
    expect(events.map(({ kind }) => kind)).toEqual(["session-started"]);

    expect(await native("session-end")).toEqual({ identity: actor, nodeId, runId });
    for (const id of [runId, nodeId, stream.id])
      expect(runtime.graph.tombstones(id)).toMatchObject([{ node_id: id, snapshot: "null" }]);

    const headerReachable = await list(stream.id).then(
      () => true,
      (error: unknown) => {
        if (isFault(error) && error.code === "activity") return false;
        throw error;
      },
    );
    const remaining = page
      .pick({ events: true })
      .parse(await runtime.invoke("agent", { command: "activity", operation: "list" }));
    expect({
      graphHandles: handles(),
      headerReachable,
      lifecycleEvents: remaining.events.map(({ kind }) => kind),
      expiryWakePending: runtime.scheduler
        .pending()
        .some(({ key }) => key === `agents/activity/${stream.id}`),
    }).toEqual({
      graphHandles: 0,
      headerReachable: false,
      lifecycleEvents: [],
      expiryWakePending: false,
    });
  },
);

testExternalSession(
  "rolls back the entire close on burn refusal",
  async ({ runtime, native, list }) => {
    const { runId, nodeId } = await native("session-start");
    const opened = await list(runId);
    runtime.graph.protect((changes) => {
      if (
        changes.some(
          (change) =>
            change.kind === "node" && change.before?.id === runId && change.after === null,
        )
      )
        throw new Fault("retain", "Keep this run");
    });
    expect(await rejected(native("session-end"))).toMatchObject({ code: "retain" });
    expect(await list(runId)).toEqual(opened);
    expect(runtime.graph.show(nodeId).state).toBe("active");
    for (const id of [runId, nodeId, opened.stream.id]) {
      expect(runtime.graph.edges(id)).toHaveLength(2);
      expect(runtime.graph.tombstones(id)).toEqual([]);
    }
  },
);

testExternalSession("retains a boundary carrying a turn ID", async ({ native, list }) => {
  const { runId } = await native("session-start", { turnId: "turn" });
  await native("session-end");
  expect((await list(runId)).events[0]?.turnId).toBe("turn");
});

testExternalSession(
  "retains a completed tool reported only at shutdown",
  async ({ native, list }) => {
    const { runId } = await native("session-start");
    await native("session-end", {
      activity: [
        { kind: "tool-ended", tool: "read", callId: "a", summary: "", outcome: "completed" },
      ],
    });
    expect((await list(runId)).events.map(({ kind }) => kind)).toEqual([
      "session-started",
      "tool-ended",
      "session-ended",
    ]);
  },
);

testExternalSession("keeps end-only history on repeated shutdown", async ({ native, list }) => {
  const closed = await native("session-end");
  expect(await native("session-end")).toEqual(closed);
  expect((await list(closed.runId)).events.map(({ kind }) => kind)).toEqual([
    "session-ended",
    "session-ended",
  ]);
});

testExternalSession("retains the starter of another run", async ({ runtime, native, list }) => {
  const { identity: starter, runId, nodeId } = await native("session-start");
  await runtime.invoke(
    "agent",
    { command: "start", seat: "claude", cwd: process.cwd(), prompt: "Check" },
    { identity: starter },
  );
  await native("session-end");
  expect(runtime.graph.show(nodeId).state).toBe("closed");
  expect((await list(runId)).stream.endedAt).not.toBeNull();
});

testExternalSession("retains a turn without message text", async ({ native, list }) => {
  const { runId } = await native("session-start");
  await native("agent-start", { turnId: "turn" });
  await native("agent-end", { turnId: "turn" });
  await native("session-end");

  const { events } = await list(runId);
  expect(events.map(({ kind }) => kind)).toEqual([
    "session-started",
    "turn-started",
    "turn-ended",
    "session-ended",
  ]);
});

testExternalSession(
  "retains earlier history after an empty reopen",
  async ({ runtime, native, list }) => {
    const opened = await native("session-start");
    await native("agent-start", {
      activity: [{ kind: "message", role: "user", summary: "Investigate VPN access" }],
    });
    await native("agent-end");
    await native("session-end");
    await waitUntil(
      async () =>
        z
          .object({ queued: z.number() })
          .parse(await runtime.invoke("agent", { command: "activity", operation: "status" }))
          .queued === 0,
    );
    const earlier = await list(opened.runId);

    expect(await native("session-start")).toEqual(opened);
    const reopened = await list(opened.runId);
    expect(reopened.stream.id).not.toBe(earlier.stream.id);
    expect(reopened.events.map(({ kind }) => kind)).toEqual(["session-started"]);
    await native("session-end");

    expect(runtime.graph.show(opened.runId).id).toBe(opened.runId);
    expect(
      await runtime.invoke("identity", { command: "show", identity: opened.identity }),
    ).toMatchObject({ id: opened.nodeId });
    expect(earlier.events.map(({ summary }) => summary)).toContain("Investigate VPN access");
    expect(await list(earlier.stream.id)).toEqual(earlier);
  },
);

testExternalSession("retains a stream with an outside link", async ({ runtime, native, list }) => {
  const { runId } = await native("session-start");
  const { stream } = await list(runId);
  const note = runtime.graph.add({ title: "Session reference" });
  runtime.graph.connect(note.id, stream.id, "references");
  await native("session-end");

  expect(runtime.graph.edge(note.id, stream.id, "references")).not.toBeNull();
  const closed = await list(runId);
  expect(closed.stream.id).toBe(stream.id);
  expect(closed.events.map(({ kind }) => kind)).toEqual(["session-started", "session-ended"]);
});

test.each(["creator", "assignee"])(
  "Work retains the %s without a Work Agents binding",
  async (role) => {
    const runtime = new Runtime({ database: ":memory:", processes });
    try {
      await runtime.start([identity(), agents(), work()]);
      const native = (event: NativeEvent) =>
        runtime.invoke("agent", {
          command: "native",
          provider: "pi",
          nativeSessionId: role,
          cwd: process.cwd(),
          event,
        });
      const { identity: name, nodeId, runId } = binding.parse(await native("session-start"));
      const { id } = z.object({ id: z.string() }).parse(
        await runtime.invoke("work", {
          command: "create",
          title: "Session participation",
          ...(role === "creator"
            ? { kind: "group", by: name }
            : { purpose: "implementation", by: "lead", assignee: name }),
        }),
      );
      await native("session-end");
      const participant = { name, nodeId, kind: "identity", roles: [role] };
      expect(await runtime.invoke("work", { command: "show", id })).toMatchObject({
        participants:
          role === "creator"
            ? [participant]
            : [{ name: "lead", kind: "named", roles: ["creator", "assigner"] }, participant],
      });
      expect(runtime.graph.show(nodeId).state).toBe("closed");
      const { stream } = page.parse(
        await runtime.invoke("agent", { command: "activity", operation: "list", id: runId }),
      );
      expect(stream.endedAt).not.toBeNull();
    } finally {
      await runtime.stop();
    }
  },
);

test("external native session retains an assignment binding and releases work on close", async () => {
  const runtime = new Runtime({ database: ":memory:", processes });
  try {
    await runtime.start([identity(), agents(), work(), workAgents({ checkIntervalMs: 1000 })]);
    const native = (event: NativeEvent) =>
      runtime.invoke("agent", {
        command: "native",
        provider: "pi",
        nativeSessionId: "worker",
        cwd: process.cwd(),
        audience: "agent",
        event,
      });
    const { identity: assignee, nodeId, runId } = binding.parse(await native("session-start"));
    const { id } = z.object({ id: z.string() }).parse(
      await runtime.invoke(
        "work",
        {
          command: "create",
          title: "Session assignment",
          purpose: "implementation",
          by: "lead",
          assignee,
        },
        { env: {} },
      ),
    );
    const show = () => runtime.invoke("work", { command: "show", id });
    expect(await show()).toMatchObject({ item: { assignment: { assignee } } });
    await native("session-end");
    await runtime.drain();
    expect(runtime.graph.show(nodeId).state).toBe("closed");
    expect(runtime.graph.show(runId).id).toBe(runId);
    expect(await show()).toMatchObject({ item: { assignment: null } });
  } finally {
    await runtime.stop();
  }
});

testExternalSession("retains usage reported only at shutdown", async ({ runtime, native }) => {
  const { runId } = await native("session-start");
  const usage = {
    scope: "session",
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    cost: null,
  } satisfies RunUsage;
  await native("session-end", { activity: [{ kind: "usage", usage }] });

  const activity = await runtime.invoke("agent", {
    command: "activity",
    operation: "peek",
    id: runId,
  });
  expect(activity).toMatchObject({ latestUsage: usage });
});

test("packed native plugins report tools, visible message excerpts and harness-reported usage through the public CLI", async () => {
  const host = await system();
  const settled = () =>
    waitUntil(
      async () =>
        z
          .object({ queued: z.number() })
          .parse(await host.cli(["--workspace", "activity", "agent", "activity", "status"]))
          .queued === 0,
    );
  try {
    const workspace = await host.workspace("activity", [
      "@botlake/extension-identity",
      "@botlake/extension-flags",
      "@botlake/extension-agents",
    ]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const { coreVersion } = z
      .object({ coreVersion: z.string() })
      .parse(await host.botlake(["lake", "status", "--workspace", workspace]));
    const captureV1 = Bun.semver.satisfies(coreVersion, ">=0.19.0");
    const plugin = join(workspace, "node_modules/@botlake/identity");
    const state = join(await realpath(host.home), "dialogue-state");
    await mkdir(join(state, "botlake"), { recursive: true });
    await writeFile(join(state, "botlake/dialogue.enabled"), "");
    const checkedBl = join(workspace, "stdin-only-bl");
    await writeFile(
      checkedBl,
      `#!/bin/sh\n[ "$#" = 7 ] && [ "$5" = --input ] && [ "$6" = - ] || exit 3\nexec ${JSON.stringify(host.blBin)} "$@"\n`,
    );
    await chmod(checkedBl, 0o700);
    const env = {
      ...host.env,
      XDG_STATE_HOME: state,
      BL_BIN: checkedBl,
      BL_WORKSPACE: workspace,
      BL_RUN_REFERENCE: undefined,
      BL_NATIVE_SESSION_ID: undefined,
      BL_NATIVE_PROVIDER: undefined,
    };
    async function run(
      argv: string[],
      input?: unknown,
      override: Record<string, string | undefined> = {},
    ) {
      const child = Bun.spawn(argv, {
        cwd: workspace,
        env: { ...env, ...override },
        stdin: input === undefined ? "ignore" : new Blob([JSON.stringify(input)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stderr).toBe("");
      expect(exit).toBe(0);
      return stdout;
    }
    // Minimal lines in the shape each host writes; the last totals are the session figure.
    const transcripts = {
      claude: [
        `{"type":"cost-state","totalCostUSD":0.5,"modelUsage":{"a":{"inputTokens":1,"outputTokens":1,"cacheReadInputTokens":1,"cacheCreationInputTokens":1}}}`,
        `{"type":"user"}`,
        `{"type":"cost-state","sessionId":"s","totalCostUSD":0.25,"modelUsage":{"claude-a":{"inputTokens":10,"outputTokens":2,"thinkingTokens":1,"cacheReadInputTokens":100,"cacheCreationInputTokens":4,"costUSD":0.2},"claude-b":{"inputTokens":1,"outputTokens":2,"cacheReadInputTokens":1,"cacheCreationInputTokens":4,"costUSD":0.05}}}`,
      ],
      codex: [
        `{"type":"event_msg","payload":{"type":"token_count","info":null}}`,
        `{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":0,"output_tokens":50,"reasoning_output_tokens":20,"total_tokens":1050}}}}`,
        `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"a","status":"failed","exit_code":1,"aggregated_output":"${"x".repeat(3000)}1 fail\\n"}}}`,
        `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"ok","status":"completed","exit_code":0,"aggregated_output":"fine\\n"}}}`,
        `{"type":"event_msg","payload":{"type":"task_complete"}}`,
      ],
    };
    const sessionUsage = {
      claude: {
        scope: "session",
        inputTokens: 11,
        outputTokens: 4,
        cacheReadTokens: 101,
        cacheWriteTokens: 8,
        totalTokens: 124,
        cost: { amount: 0.25, currency: "USD" },
      },
      codex: {
        scope: "session",
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        totalTokens: 1050,
        cost: null,
      },
    };
    for (const provider of ["codex", "claude"] as const) {
      const nativeSessionId = `${provider}-activity`;
      const transcript = join(workspace, `${provider}.jsonl`);
      await Bun.write(transcript, `${transcripts[provider].join("\n")}\n`);
      const send = (name: string, extra: Record<string, unknown> = {}) =>
        run(["bun", join(plugin, "hook.ts"), provider], {
          hook_event_name: name,
          session_id: nativeSessionId,
          cwd: workspace,
          transcript_path: transcript,
          ...(provider === "codex" ? { turn_id: "turn" } : { prompt_id: "turn" }),
          ...extra,
        });
      const startup = await send("SessionStart");
      const id = sessionIdentity({ provider, nativeSessionId });
      expect(startup).toContain(`bl --identity ${id}`);
      if (provider === "claude") {
        const envFile = join(workspace, "claude-env");
        await run(
          ["bun", join(plugin, "hook.ts"), provider],
          {
            hook_event_name: "SessionStart",
            session_id: nativeSessionId,
            cwd: workspace,
            transcript_path: transcript,
            prompt_id: "turn",
          },
          { CLAUDE_ENV_FILE: envFile },
        );
        expect(await Bun.file(envFile).text()).toContain(`export BL_ACTOR='${id}'`);
      }
      const submitted = `Investigate VPN access ${"x".repeat(3000)}`;
      await send("UserPromptSubmit", { prompt: submitted });
      expect(
        await Bun.file(join(state, `${provider}-dialogue`, `${nativeSessionId}.jsonl`)).text(),
      ).toContain(submitted);
      await settled();
      const preview = await host.cli(["--workspace", "activity", "agent", "activity", "peek", id]);
      const message = z
        .object({
          recent: z.array(
            z.object({ kind: z.string(), summary: z.string(), truncated: z.boolean() }),
          ),
        })
        .parse(preview)
        .recent.find((event) => event.kind === "message");
      expect(message?.summary).toHaveLength(160);
      expect(message?.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThan(1000);
      await send("PreToolUse", {
        tool_use_id: "a",
        tool_name: "Bash",
        tool_input: { command: "bun test" },
      });
      await send("PreToolUse", {
        tool_use_id: "b",
        tool_name: "Read",
        tool_input: { file_path: "README.md" },
      });
      await send("PostToolUse", {
        tool_use_id: "b",
        tool_name: "Read",
        tool_input: { file_path: "README.md" },
      });
      const live = peek.parse(
        await host.bl("activity", "agent", {
          command: "activity",
          operation: "peek",
          showEvents: true,
          showStream: true,
          id,
        }),
      );
      expect(live.outstandingTools.map((event) => event.callId)).toEqual(["a"]);
      await send(provider === "claude" ? "PostToolUseFailure" : "PostToolUse", {
        tool_use_id: "a",
        tool_name: "Bash",
        tool_input: { command: "bun test" },
        ...(provider === "claude" ? { error: `Exit code 1\n${"x".repeat(3000)}1 fail` } : {}),
      });
      await send("PostToolUse", {
        tool_use_id: "ok",
        tool_name: "Bash",
        tool_input: { command: "echo fine" },
      });
      if (provider === "claude") {
        await send("PreToolUse", {
          tool_use_id: "interrupted",
          tool_name: "Bash",
          tool_input: { command: "sleep 1" },
        });
        await send("PostToolUseFailure", {
          tool_use_id: "interrupted",
          tool_name: "Bash",
          is_interrupt: true,
        });
      }
      await send("Stop", {
        last_assistant_message: "VPN investigation complete",
        ...(provider === "codex" ? { model: "gpt-6.2-sol" } : {}),
      });
      if (provider === "codex") {
        const stopped = await host.cli([
          "--workspace",
          "activity",
          "agent",
          "activity",
          "peek",
          id,
          "--show-stream",
        ]);
        expect(stopped).toMatchObject({
          stream: { endedAt: null },
          latestUsage: sessionUsage.codex,
          // (200 * $2 + 800 * $0.10 + 50 * $10) per million tokens.
          estimatedCost: { amount: 0.00098, currency: "USD", partial: false },
        });
        const observed = z
          .object({ stream: header.extend({ lastObservedAt: z.number() }) })
          .parse(stopped);
        using db = new Database(join(workspace, ".botlake/world.db"), { readonly: true });
        // Versioned hooks timestamp the observation before the lake receives it.
        const usage = z
          .object({ at: z.number(), received_at: z.number() })
          .parse(
            db
              .query(
                "SELECT at, received_at FROM run_activity_events WHERE activity_id = ? AND kind = 'usage'",
              )
              .get(observed.stream.id),
          );
        expect(usage.at).toBeLessThanOrEqual(usage.received_at);
        expect(usage.received_at).toBe(observed.stream.lastObservedAt);
        expect(
          db
            .query(`
          SELECT activity_id, at, turn_id, model, input_tokens, cache_read_tokens,
                 cache_write_tokens, output_tokens, total_tokens, usd, rate_date
          FROM run_activity_estimates
        `)
            .all(),
        ).toEqual([
          {
            activity_id: observed.stream.id,
            at: usage.at,
            turn_id: "turn",
            model: "gpt-6.2-sol",
            input_tokens: 200,
            cache_read_tokens: 800,
            cache_write_tokens: 0,
            output_tokens: 50,
            total_tokens: 1050,
            usd: 0.00098,
            rate_date: "2026-12-17",
          },
        ]);
      }
      await send("SessionEnd");
      await settled();
      const recorded = page.parse(
        await host.cli(["--workspace", "activity", "agent", "activity", "list", id]),
      );
      expect(recorded.stream.sessionPath).toBe(transcript);
      const usageEvents = z
        .object({ events: z.array(z.object({ kind: z.string(), usage: z.unknown() })) })
        .parse(
          await host.bl("activity", "agent", {
            command: "activity",
            operation: "list",
            id,
            limit: 100,
          }),
        )
        .events.filter((event) => event.kind === "usage");
      // Stop snapshots and SessionEnd settles; the later session figure replaces the earlier.
      expect(usageEvents.map((event) => event.usage)).toEqual([sessionUsage[provider]]);
      expect(
        recorded.events.filter((event) => event.kind === "message").map((event) => event.role),
      ).toEqual(["user", "assistant"]);
      expect(recorded.events.find((event) => event.role === "user")?.truncated).toBe(true);
      expect(recorded.events.find((event) => event.role === "user")?.summary).toHaveLength(2048);
      expect(
        recorded.events.find((event) => event.kind === "tool-ended" && event.callId === "a")
          ?.outcome,
      ).toBe("failed");
      // An error keeps its tail. Legacy completion only reports the command again, not output.
      const failed = recorded.events.find(
        (event) => event.kind === "tool-ended" && event.callId === "a",
      );
      expect(failed?.summary).toHaveLength(2048);
      expect(failed?.summary.endsWith("1 fail" + (provider === "codex" ? "\n" : ""))).toBe(true);
      expect(failed?.truncated).toBe(true);
      expect(
        recorded.events.find((event) => event.kind === "tool-ended" && event.callId === "ok"),
      ).toMatchObject({
        outcome: "completed",
        summary: provider === "codex" && captureV1 ? "fine\n" : "",
      });
      if (provider === "claude")
        expect(
          recorded.events.find(
            (event) => event.kind === "tool-ended" && event.callId === "interrupted",
          )?.outcome,
        ).toBe("cancelled");
      expect(
        recorded.events
          .filter((event) => event.kind === "message" || event.kind.startsWith("tool-"))
          .every((event) => event.turnId === "turn"),
      ).toBe(true);
      expect(recorded.events.findIndex((event) => event.role === "assistant")).toBeLessThan(
        recorded.events.findIndex((event) => event.kind === "turn-ended"),
      );
      expect(recorded.events.findIndex((event) => event.kind === "turn-started")).toBeLessThan(
        recorded.events.findIndex((event) => event.role === "user"),
      );
      const cli = page.parse(
        await host.cli([
          "--workspace",
          "activity",
          "agent",
          "activity",
          "search",
          "investigation complete",
          "--target",
          id,
        ]),
      );
      expect(cli.events.map((event) => event.summary)).toEqual(["VPN investigation complete"]);
    }
    const piHost = join(workspace, "pi-host.ts");
    await Bun.write(
      piHost,
      `import identity from "@botlake/identity/pi";
const handlers=new Map(); identity({on(name,fn){handlers.set(name,fn)}});
const ctx={cwd:process.cwd(),model:{provider:"fixture",id:"model"},thinkingLevel:"high",sessionManager:{getSessionId:()=>"pi-activity",getSessionFile:()=>"/native/pi.jsonl"}};
const emit=async(name,event={})=>await handlers.get(name)(event,ctx);
await emit("session_start");console.log(JSON.stringify({actor:process.env.BL_ACTOR,model:process.env.BL_MODEL,effort:process.env.BL_EFFORT}));await emit("agent_start");
await emit("message_end",{message:{role:"user",content:"Investigate VPN access"}});
await emit("tool_execution_start",{toolCallId:"pi-call",toolName:"bash",args:{command:"bun test"}});
await emit("tool_execution_end",{toolCallId:"pi-call",toolName:"bash",isError:false});
await emit("message_end",{message:{role:"assistant",content:[],usage:{input:0,output:0,totalTokens:0}}});
await emit("message_end",{message:{role:"assistant",content:[{type:"thinking",thinking:"private reasoning"},{type:"text",text:"VPN findings"}],usage:{input:10,output:5,cacheRead:2,cacheWrite:0,totalTokens:17,cost:{total:0.001}}}});
await emit("tool_execution_start",{toolCallId:"pi-fail",toolName:"bash",args:{command:"bun test"}});
await emit("tool_execution_end",{toolCallId:"pi-fail",toolName:"bash",isError:true,result:{content:[{type:"text",text:"x".repeat(3000)+"1 fail"},{type:"image"}]}});
await emit("agent_end");await emit("session_shutdown");`,
    );
    const piOutput = z
      .object({ actor: z.string(), model: z.string(), effort: z.string() })
      .parse(JSON.parse((await run(["bun", piHost])).trim()) as unknown);
    const id = sessionIdentity({ provider: "pi", nativeSessionId: "pi-activity" });
    expect(piOutput).toEqual({ actor: id, model: "fixture/model", effort: "high" });
    await settled();
    const pi = peek.parse(
      await host.cli([
        "--workspace",
        "activity",
        "agent",
        "activity",
        "peek",
        id,
        "--show-stream",
        "--show-events",
        "--limit",
        "20",
      ]),
    );
    expect(pi.outstandingTools).toEqual([]);
    // Capture v1 also accounts for the assistant event without visible text.
    expect(
      pi.recent.filter((event) => event.kind === "message").map((event) => event.summary),
    ).toEqual(
      captureV1
        ? ["Investigate VPN access", "", "VPN findings"]
        : ["Investigate VPN access", "VPN findings"],
    );
    expect(pi.latestUsage).toEqual({
      scope: "session",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
      totalTokens: 17,
      cost: { amount: 0.001, currency: "USD" },
    });
    const piFailed = page
      .parse(await host.cli(["--workspace", "activity", "agent", "activity", "list", id]))
      .events.find((event) => event.kind === "tool-ended" && event.callId === "pi-fail");
    expect(piFailed).toMatchObject({ outcome: "failed", truncated: true });
    expect(piFailed?.summary).toHaveLength(2048);
    expect(piFailed?.summary.endsWith("1 fail")).toBe(true);
    expect(pi.stream.sessionPath).toBe("/native/pi.jsonl");
    expect(JSON.stringify(pi)).not.toContain("private reasoning");
    const usageRows = z
      .object({ events: z.array(z.object({ kind: z.string(), usage: z.unknown() })) })
      .parse(
        await host.bl("activity", "agent", {
          command: "activity",
          operation: "list",
          id,
          limit: 100,
        }),
      );
    // One session figure at shutdown replaces the per-message events.
    expect(usageRows.events.filter((event) => event.kind === "usage")).toHaveLength(1);
    expect(
      await host.cli(["--workspace", "activity", "agent", "activity", "peek"], false),
    ).toContain("Required positional: target");
    expect(
      await host.cli(
        ["--workspace", "activity", "agent", "activity", "peek", id, "--after", "1"],
        false,
      ),
    ).toContain("Unknown flag: --after");
    const global = z
      .object({ stream: z.null(), events: z.array(detail) })
      .parse(
        await host.cli(["--workspace", "activity", "agent", "activity", "search", "VPN findings"]),
      );
    expect(global.events.map((event) => event.summary)).toEqual(["VPN findings"]);
  } finally {
    await host.close();
  }
}, 60000);

type NativeDetails = Pick<z.input<typeof registrationSchema>, "activity" | "turnId">;

function testExternalSession(
  name: string,
  verify: (fixture: {
    runtime: Runtime;
    native: (event: NativeEvent, details?: NativeDetails) => Promise<z.infer<typeof binding>>;
    list: (id: string) => Promise<z.infer<typeof page>>;
  }) => Promise<void>,
): void {
  test(`external native session ${name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "botlake-external-activity-"));
    const clock = new ManualClock(1000);
    const runtime = new Runtime({ database: join(dir, "lake.sqlite"), clock, processes });
    try {
      await runtime.start([identity(), agents()]);
      await verify({
        runtime,
        native: async (event, details) =>
          binding.parse(
            await runtime.invoke("agent", {
              command: "native",
              provider: "codex",
              nativeSessionId: "external-activity",
              cwd: dir,
              event,
              ...details,
            }),
          ),
        list: async (id) =>
          page.parse(await runtime.invoke("agent", { command: "activity", operation: "list", id })),
      });
    } finally {
      await runtime.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

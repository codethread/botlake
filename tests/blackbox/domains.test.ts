import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  sql,
  noteAttributes,
  noteRelations,
  Runtime,
  ManualClock,
  type Context,
  type Extension,
} from "@botlake/core";
import { cron as cronExtension, Cron, defineJob, nextFire } from "@botlake/extension-cron";
import { diary, diaryAttributes } from "@botlake/extension-diary";
import { identity, identityAttributes, identityRelations } from "@botlake/extension-identity";
import { work } from "@botlake/extension-work";
import { z } from "zod";

const nextAtHistory = z.compile(z.array(z.object({ next_at: z.number() })));
const statusHistory = z.compile(z.array(z.object({ status: z.string() })));

test("Identity recovers a repeated native session startup", async () => {
  const result = z.compile(
    z.object({
      identity: z.string(),
      nodeId: z.string(),
      instruction: z.string(),
      result: z.enum(["created", "recovered"]),
    }),
  );
  await world([identity()], new ManualClock(1000), async (runtime) => {
    const created = result.parse(
      await runtime.invoke("identity", {
        command: "startup",
        provider: "codex",
        nativeSessionId: "actual",
      }),
    );
    expect(created.result).toBe("created");
    expect(
      result.parse(
        await runtime.invoke("identity", {
          command: "startup",
          provider: "codex",
          nativeSessionId: "actual",
        }),
      ),
    ).toEqual({ ...created, result: "recovered" });
  });
});

test("domain defaults use normalized caller identity without changing subjects", async () => {
  await world([identity(), diary(), work()], new ManualClock(1000), async (runtime) => {
    const registered = z.object({ identity: z.string() }).parse(
      await runtime.invoke("identity", {
        command: "startup",
        provider: "codex",
        nativeSessionId: "caller-session",
      }),
    );
    const options = { identity: registered.identity, env: { BL_ACTOR: "inherited-launcher" } };

    const shown = z
      .object({ attributes: z.record(z.string(), z.unknown()) })
      .parse(await runtime.invoke("identity", { command: "show" }, options));
    expect(shown.attributes["identity/id"]).toBe(registered.identity);

    const entry = z
      .object({ identity: z.string() })
      .parse(await runtime.invoke("diary", { command: "add", text: "evidence" }, options));
    expect(entry.identity).toBe(registered.identity);

    const created = z.object({ id: z.string() }).parse(
      await runtime.invoke(
        "work",
        {
          command: "create",
          purpose: "implementation",
          title: "Distinct assignment",
          assignee: "subject",
        },
        options,
      ),
    );
    const detail = z
      .object({
        item: z.object({ assignment: z.object({ assignee: z.string(), by: z.string() }) }),
      })
      .parse(await runtime.invoke("work", { command: "show", id: created.id }));
    expect(detail.item.assignment).toMatchObject({
      assignee: "subject",
      by: registered.identity,
    });
  });
});

test("Diary entries stored by the retired note helper and by Diary read alike", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-diary-"));
  const database = join(dir, "world.db");
  const clock = new ManualClock(1000);
  const startup = { command: "startup", provider: "codex", nativeSessionId: "diarist" };
  try {
    // Seed the helper's exact stored form before Diary is active to guard its namespace.
    const before = new Runtime({ database, clock });
    await before.start([identity()]);
    const { identity: name, nodeId } = z
      .object({ identity: z.string(), nodeId: z.string() })
      .parse(await before.invoke("identity", startup));
    const old = before.graph.add({
      title: "Note",
      state: "closed",
      attributes: {
        [diaryAttributes.entry]: true,
        [identityAttributes.byIdentity]: name,
        [noteAttributes.text]: "Old entry",
        [noteAttributes.at]: "1970-01-01T00:00:01.000Z",
      },
    });
    before.graph.connect(old.id, nodeId, noteRelations.notes);
    before.graph.connect(nodeId, old.id, identityRelations.attributed);
    await before.stop();

    clock.advance(2000);
    const after = new Runtime({ database, clock });
    await after.start([identity(), diary()]);
    try {
      const options = { identity: name };
      const { id: fresh } = z
        .object({ id: z.string() })
        .parse(await after.invoke("diary", { command: "add", text: "New entry" }, options));
      const entries = [
        { id: old.id, at: "1970-01-01T00:00:01.000Z", text: "Old entry" },
        { id: fresh, at: "1970-01-01T00:00:02.000Z", text: "New entry" },
      ];
      expect(await after.invoke("diary", { command: "list" }, options)).toEqual({
        identity: name,
        entries: entries.map(({ text, ...entry }) => ({ ...entry, preview: text })),
        nextCursor: null,
      });
      for (const entry of entries)
        expect(await after.invoke("diary", { command: "show", id: entry.id })).toEqual({
          ...entry,
          identity: name,
        });
      const stored = (id: string) => {
        const { title, state, attributes } = after.graph.show(id);
        const edges = after.graph
          .edges(id)
          .map((edge) => `${edge.relation} ${edge.from_id === id ? edge.to_id : edge.from_id}`);
        return { title, state, keys: Object.keys(attributes).toSorted(), edges: edges.toSorted() };
      };
      expect(stored(fresh)).toEqual(stored(old.id));
    } finally {
      await after.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("calendar parser handles spring and fall DST and interval jobs retain cadence on restart", async () => {
  const calendar = { expression: "0 9 * * *", timezone: "Europe/London" };
  expect(new Date(nextFire(calendar, Date.parse("2026-03-28T09:00:00Z"))).toISOString()).toBe(
    "2026-03-29T08:00:00.000Z",
  );
  expect(new Date(nextFire(calendar, Date.parse("2026-10-24T08:00:00Z"))).toISOString()).toBe(
    "2026-10-25T09:00:00.000Z",
  );
  const transition = { expression: "30 1 * * *", timezone: "Europe/London" };
  expect(new Date(nextFire(transition, Date.parse("2026-03-28T01:30:00Z"))).toISOString()).toBe(
    "2026-03-29T01:30:00.000Z",
  );
  expect(new Date(nextFire(transition, Date.parse("2026-10-24T00:30:00Z"))).toISOString()).toBe(
    "2026-10-25T00:30:00.000Z",
  );
  expect(new Date(nextFire(transition, Date.parse("2026-10-25T00:30:00Z"))).toISOString()).toBe(
    "2026-10-26T01:30:00.000Z",
  );
  const clock = new ManualClock(0);
  const ids: string[] = [];
  let cron: Cron | undefined;
  const extension: Extension = {
    name: "jobs",
    activate(ctx: Context) {
      const service = new Cron(
        ctx,
        [
          defineJob({
            id: "tick",
            action: "tick",
            schedule: { everyMs: 1000 },
            missed: "catch-up",
            overlap: "queue",
          }),
        ],
        {
          tick: (_, occurrence) => {
            ids.push(occurrence.id);
          },
        },
      );
      cron = service;
      ctx.resource(service);
    },
  };
  await world([extension], clock, async (runtime, path) => {
    clock.advance(3500);
    await runtime.drain();
    await cron?.drain();
    expect(ids).toEqual(["tick/1000", "tick/2000", "tick/3000"]);
    expect(nextAtHistory.parse(cron?.status())[0]?.next_at).toBe(4000);
    await runtime.stop();
    const second = new Runtime({ database: path, clock });
    try {
      await second.start([extension]);
      expect(nextAtHistory.parse(cron?.status())[0]?.next_at).toBe(4000);
      clock.advance(4000);
      await second.drain();
      await cron?.drain();
      expect(ids.at(-1)).toBe("tick/4000");
    } finally {
      await second.stop();
    }
  });
});

test("cron overlap and retry outcomes retain occurrence IDs and attempt evidence", async () => {
  const clock = new ManualClock(0);
  const gate = Promise.withResolvers<void>();
  let service: Cron | undefined;
  let attempts = 0;
  const extension: Extension = {
    name: "jobs",
    activate(ctx) {
      service = new Cron(
        ctx,
        [
          defineJob({
            id: "blocked",
            action: "blocked",
            schedule: { everyMs: 1000 },
            overlap: "skip",
          }),
          defineJob({
            id: "retry",
            action: "retry",
            schedule: { everyMs: 10000 },
            retry: { attempts: 1, delayMs: 500 },
          }),
        ],
        {
          blocked: async () => {
            await gate.promise;
          },
          retry: () => {
            attempts++;
            if (attempts === 1) throw new Error("first attempt");
          },
        },
      );
      ctx.resource(service);
    },
  };
  await world([extension], clock, async (runtime) => {
    clock.advance(1000);
    await runtime.drain();
    clock.advance(2000);
    await runtime.drain();
    expect(statusHistory.parse(service?.history("blocked")).map((row) => row.status)).toEqual([
      "running",
      "skipped",
    ]);
    gate.resolve();
    await service?.drain();
    clock.advance(10000);
    await runtime.drain();
    await service?.drain();
    clock.advance(10500);
    await runtime.drain();
    await service?.drain();
    const history = z
      .compile(z.array(z.object({ id: z.string(), attempt: z.number(), status: z.string() })))
      .parse(service?.history("retry"));
    expect(history).toEqual([{ id: "retry/10000", attempt: 2, status: "succeeded" }]);
  });
});

test("cron records a failure across host sleep as slept, without retrying, and runs once on blind clocks", async () => {
  const rows = z.compile(
    z.array(z.object({ attempt: z.number(), status: z.string(), error: z.string().nullable() })),
  );
  const outcome = async (
    observe: boolean,
    retry: { attempts: number; delayMs: number },
    action: (clock: ManualClock) => Promise<void>,
  ) => {
    const clock = new ManualClock(0);
    // Without observation, a clock that cannot see sleep but shares the runtime's timers.
    const blind = { now: () => clock.now(), arm: clock.arm.bind(clock) };
    let runs = 0;
    let service: Cron | undefined;
    const extension: Extension = {
      name: "jobs",
      activate(ctx) {
        service = new Cron(
          observe
            ? ctx
            : new Proxy(ctx, {
                get: (target, key) => {
                  const value: unknown = key === "clock" ? blind : Reflect.get(target, key);
                  return value;
                },
              }),
          [defineJob({ id: "job", action: "job", schedule: { everyMs: 10000 }, retry })],
          {
            job: async () => {
              runs++;
              await action(clock);
            },
          },
        );
        ctx.resource(service);
      },
    };
    let history: unknown[] = [];
    let page: unknown;
    await world([extension], clock, async (runtime) => {
      clock.advance(10000);
      await runtime.drain();
      await service?.drain();
      clock.advance(16000);
      await runtime.drain();
      await service?.drain();
      history = service?.history("job") ?? [];
      page = service?.historyPage({ job: "job", details: true });
    });
    return { runs, first: rows.parse(history)[0], page };
  };

  const slept = await outcome(true, { attempts: 2, delayMs: 500 }, async (clock) => {
    clock.suspend(5000);
    throw new Error("ssh: connect to host github.com: Operation timed out");
  });
  expect(slept).toMatchObject({
    runs: 1,
    first: { attempt: 1, status: "slept" },
    page: { items: [{ status: "slept" }] },
  });
  expect(slept.first?.error).toContain("Host slept for at least 5s while this ran: ssh: connect");
  expect(
    await outcome(false, { attempts: 0, delayMs: 500 }, async () => {
      throw new Error("offline");
    }),
  ).toMatchObject({
    runs: 1,
    first: {
      attempt: 1,
      status: "failed",
      error: "Error: offline (This clock does not observe host sleep)",
    },
  });
  // An unprintable rejection still settles the row instead of leaving it running.
  expect(
    await outcome(true, { attempts: 0, delayMs: 500 }, async () => {
      throw Object.create(null);
    }),
  ).toMatchObject({ runs: 1, first: { status: "failed", error: "[object Object]" } });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  expect(
    await outcome(false, { attempts: 0, delayMs: 500 }, async () => {
      // Inspecting this value reaches a revoked proxy, so instanceof and String both throw.
      throw Object.create(revoked.proxy);
    }),
  ).toMatchObject({ runs: 1, first: { status: "failed" } });
});

test("missed-run policies tolerate timer jitter and namespaced jobs do not overlap each other", async () => {
  const clock = new ManualClock(0);
  const gate = Promise.withResolvers<void>();
  let service: Cron | undefined;
  const extension: Extension = {
    name: "policy",
    activate(ctx) {
      service = new Cron(
        ctx,
        [
          defineJob({ id: "foo/bar", action: "block", schedule: { everyMs: 1000 } }),
          defineJob({ id: "foo", action: "done", schedule: { everyMs: 2000 } }),
          defineJob({ id: "skip", action: "done", schedule: { everyMs: 1000 }, missed: "skip" }),
          defineJob({ id: "once", action: "done", schedule: { everyMs: 1000 }, missed: "once" }),
        ],
        {
          block: async () => {
            await gate.promise;
          },
          done: () => null,
        },
      );
      ctx.resource(service);
    },
  };
  await world([extension], clock, async (runtime) => {
    clock.advance(1001);
    await runtime.drain();
    expect(statusHistory.parse(service?.history("skip"))[0]?.status).toBe("succeeded");
    clock.advance(3500);
    await runtime.drain();
    expect(statusHistory.parse(service?.history("foo"))[0]?.status).toBe("succeeded");
    expect(statusHistory.parse(service?.history("skip"))[1]?.status).toBe("skipped");
    expect(
      z
        .compile(z.array(z.object({ scheduled_at: z.number() })))
        .parse(service?.history("once"))
        .map((row) => row.scheduled_at),
    ).toEqual([1000, 3000]);
    gate.resolve();
    await service?.drain();
  });
});

test("Cron recovers an interrupted occurrence with its stable ID and preserved attempt history", async () => {
  const clock = new ManualClock(0);
  const seen: string[] = [];
  let service: Cron | undefined;
  const extension: Extension = {
    name: "recovery",
    activate(ctx) {
      service = new Cron(
        ctx,
        [defineJob({ id: "recover", action: "done", schedule: { everyMs: 1000 } })],
        {
          done: (_, occurrence) => {
            seen.push(occurrence.id);
          },
        },
      );
      ctx.resource(service);
    },
  };
  await world([extension], clock, async (runtime, path) => {
    // Durable state left by an interrupted handler, before it could record an outcome.
    runtime.graph.db
      .query(sql`
        INSERT INTO cron_occurrences (id, job, scheduled_at, status, attempt)
        VALUES ('recover/0', 'recover', 0, 'running', 1)
      `)
      .run();
    await runtime.stop();
    const recovered = new Runtime({ database: path, clock });
    try {
      await recovered.start([extension]);
      await service?.drain();
      expect(seen).toEqual(["recover/0"]);
      expect(
        z
          .compile(z.array(z.object({ attempt: z.number(), status: z.string() })))
          .parse(service?.history("recover")),
      ).toEqual([{ attempt: 2, status: "succeeded" }]);
    } finally {
      await recovered.stop();
    }
  });
});

test("Cron allows explicitly concurrent occurrences and persists exhausted failures", async () => {
  const clock = new ManualClock(0);
  const gate = Promise.withResolvers<void>();
  let service: Cron | undefined;
  const extension: Extension = {
    name: "concurrent-jobs",
    activate(ctx) {
      service = new Cron(
        ctx,
        [
          defineJob({
            id: "parallel",
            action: "block",
            schedule: { everyMs: 1000 },
            overlap: "allow",
          }),
          defineJob({ id: "failure", action: "fail", schedule: { everyMs: 1000 } }),
        ],
        {
          block: async () => {
            await gate.promise;
          },
          fail: () => {
            throw new Error("action failed");
          },
        },
      );
      ctx.resource(service);
    },
  };
  await world([extension], clock, async (runtime) => {
    try {
      clock.advance(1000);
      await runtime.drain();
      clock.advance(2000);
      await runtime.drain();
      const outcomes = z.compile(
        z.array(
          z.object({
            id: z.string(),
            status: z.string(),
            attempt: z.number(),
            error: z.string().nullable(),
          }),
        ),
      );
      expect(outcomes.parse(service?.history("parallel")).map((entry) => entry.status)).toEqual([
        "running",
        "running",
      ]);
      expect(outcomes.parse(service?.history("failure"))).toEqual([
        { id: "failure/1000", status: "failed", attempt: 1, error: "Error: action failed" },
        { id: "failure/2000", status: "failed", attempt: 1, error: "Error: action failed" },
      ]);
    } finally {
      gate.resolve();
      await service?.drain();
    }
    expect(statusHistory.parse(service?.history("parallel")).map((entry) => entry.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
  });
});

// -- Private helpers --

test("cron run queues an on-demand occurrence under the job's policies without moving its schedule", async () => {
  const clock = new ManualClock(500);
  const gate = Promise.withResolvers<void>();
  const ids: string[] = [];
  const run = z.compile(
    z.strictObject({
      id: z.string(),
      job: z.string(),
      scheduledAt: z.number(),
      status: z.string(),
    }),
  );
  const page = z.compile(
    z.object({
      items: z.array(
        z.object({ id: z.string(), status: z.string().optional(), nextAt: z.number().optional() }),
      ),
    }),
  );
  const jobs = cronExtension({
    jobs: [defineJob({ id: "deploy", action: "deploy", schedule: { everyMs: 10000 } })],
    actions: {
      deploy: async (_, occurrence) => {
        ids.push(occurrence.id);
        await gate.promise;
      },
    },
  });
  await world([jobs], clock, async (runtime) => {
    try {
      expect(run.parse(await runtime.invoke("cron", { command: "run", job: "deploy" }))).toEqual({
        id: "deploy/run-500",
        job: "deploy",
        scheduledAt: 500,
        status: "running",
      });
      clock.advance(501);
      expect(
        run.parse(await runtime.invoke("cron", { command: "run", job: "deploy" })).status,
      ).toBe("skipped");
      const missing = await runtime.invoke("cron", { command: "run", job: "missing" }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(missing).toMatchObject({ code: "not-found" });
    } finally {
      gate.resolve();
    }
    await runtime.drain();
    await Bun.sleep(0);
    const history = page.parse(await runtime.invoke("cron", { command: "history", job: "deploy" }));
    expect(history.items.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "deploy/run-500", status: "succeeded" },
      { id: "deploy/run-501", status: "skipped" },
    ]);
    expect(ids).toEqual(["deploy/run-500"]);
    const status = page.parse(await runtime.invoke("cron", { command: "status" }));
    expect(status.items[0]?.nextAt).toBe(10500);
  });
});

async function world(
  extensions: Extension[],
  clock: ManualClock,
  run: (runtime: Runtime, path: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "botlake-domains-"));
  const path = join(dir, "world.db");
  const runtime = new Runtime({ database: path, clock });
  try {
    await runtime.start(extensions);

    await run(runtime, path);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Runtime, defineEvent, isStream, type Context } from "@botlake/core";
import { agentsChanged } from "@botlake/extension-agents";
import { identityRetentionRequested, identitySessionEnded } from "@botlake/extension-identity";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { system } from "./fixtures/system.ts";

const changedEvent = defineEvent({
  name: "fixture.changed",
  phase: "afterCommit",
  schema: z.object({ ids: z.array(z.string()) }),
});
const writing = defineEvent({
  name: "fixture.writing",
  phase: "transactional",
  schema: z.object({ id: z.string() }),
});
const records = {
  name: "fixture-records",
  activate(ctx: Context) {
    ctx.registerEvent(changedEvent);
    ctx.registerEvent(writing);
  },
};
const notification = z.object({
  type: z.literal("event"),
  event: z.string(),
  data: z.object({ ids: z.array(z.string()) }),
});

test("transactional hooks share rollback while committed notifications remain lake-local and cancellable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-events-"));
  const runtime = new Runtime({ database: join(dir, "lake.sqlite") });
  const other = new Runtime({ database: join(dir, "other.sqlite") });
  const changed: string[][] = [];
  const others: string[][] = [];
  let rejectBinding = true;
  let observedContext: Context | undefined;
  try {
    await runtime.start([
      records,
      {
        name: "binding-probe",
        requires: [records.name],
        activate(ctx) {
          observedContext = ctx;
          ctx.on(changedEvent, ({ ids }) => {
            changed.push(ids);
          });
          ctx.on(writing, ({ id }) => {
            ctx.graph.add({ title: "Binding probe", attributes: { source: id } });
            if (rejectBinding) throw new Error("Binding persistence failed");
          });
        },
      },
    ]);
    await other.start([
      records,
      {
        name: "observer",
        requires: [records.name],
        activate(ctx) {
          ctx.on(changedEvent, ({ ids }) => {
            others.push(ids);
          });
        },
      },
    ]);
    const { context: ctx, graph } = runtime;
    const add = (title: string) =>
      graph.atomic(() => {
        const record = graph.add({ title });
        ctx.emit(writing, { id: record.id });
        ctx.emit(changedEvent, { ids: [record.id] });
        return record;
      });
    const update = (id: string, title: string) => {
      graph.atomic(() => {
        graph.update(id, { title });
        ctx.emit(changedEvent, { ids: [id] });
      });
    };
    expect(() => add("Rolled back")).toThrow("Binding persistence failed");
    await runtime.drain();
    expect(runtime.graph.all()).toEqual([]);
    expect(changed).toEqual([]);

    rejectBinding = false;
    const created = add("Committed");
    await runtime.drain();
    expect(changed).toEqual([[created.id]]);
    expect(others).toEqual([]);
    expect(runtime.graph.all().filter((node) => node.title === "Binding probe")).toHaveLength(1);

    const unsubscribe = runtime.context.on(changedEvent, () => {
      throw new Error("Observer failed");
    });
    update(created.id, "Committed result");
    await runtime.drain();
    expect(graph.show(created.id)).toMatchObject({ title: "Committed result" });
    expect(runtime.errors.map(String)).toEqual(["Error: Observer failed"]);
    unsubscribe();
    update(created.id, "Still committed");
    await runtime.drain();
    expect(runtime.errors).toHaveLength(1);
    expect(observedContext).toBe(runtime.context);

    const controller = new AbortController();
    const stream = await runtime.invoke(
      "events",
      { command: "stream", events: [changedEvent.name] },
      { signal: controller.signal },
    );
    if (!isStream(stream)) throw new Error("Expected event stream");
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: "ready", events: [changedEvent.name] });
    const before = changed.length;
    expect(() =>
      runtime.graph.atomic(() => {
        update(created.id, "Never published");
        runtime.context.emit(changedEvent, { ids: ["rolled-back-notification"] });
        throw new Error("Abort outer transaction");
      }),
    ).toThrow("Abort outer transaction");
    await runtime.drain();
    expect(changed).toHaveLength(before);
    update(created.id, "Visible");
    await runtime.drain();
    expect(notification.parse((await iterator.next()).value).data.ids).toEqual([created.id]);
    const blockedRead = iterator.next();
    controller.abort(new Error("Consumer disconnected"));
    expect((await rejected(blockedRead)).message).toContain("Consumer disconnected");
    expect(() => {
      runtime.context.emit(writing, {
        id: created.id,
      });
    }).toThrow("requires graph.atomic");

    const mutate = runtime.context.on(changedEvent, ({ ids }) => {
      ids.length = 0;
    });
    const intact: string[][] = [];
    const read = runtime.context.on(changedEvent, ({ ids }) => {
      intact.push(ids);
    });
    runtime.context.emit(changedEvent, { ids: [created.id] });
    await runtime.drain();
    expect(intact).toEqual([[created.id]]);
    mutate();
    read();

    const overflow = await runtime.invoke("events", {
      command: "stream",
      events: [changedEvent.name],
    });
    if (!isStream(overflow)) throw new Error("Expected event stream");
    const slow = overflow[Symbol.asyncIterator]();
    await slow.next();
    for (let i = 0; i < 257; i++) runtime.context.emit(changedEvent, { ids: [created.id] });
    await runtime.drain();
    expect((await rejected(slow.next())).message).toContain("fell behind");
  } finally {
    await other.stop();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("public CLI streams filtered committed changes after a quiet ready handshake", async () => {
  const host = await system();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const workspace = await host.workspace("events", [
      "@botlake/extension-identity",
      "@botlake/extension-batteries",
      "@botlake/extension-flags",
      "@botlake/extension-agents",
    ]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const definitions = z
      .array(z.object({ name: z.string(), phase: z.string() }))
      .parse(await host.cli(["--workspace", workspace, "events", "list"]));
    expect(definitions.map((event) => event.name).toSorted()).toEqual(
      [
        "nodes.changed",
        agentsChanged.name,
        identitySessionEnded.name,
        identityRetentionRequested.name,
      ].toSorted(),
    );
    expect(definitions.find((event) => event.name === identitySessionEnded.name)?.phase).toBe(
      "transactional",
    );
    expect(
      await host.cli(["--workspace", workspace, "events", "show", agentsChanged.name]),
    ).toMatchObject({
      name: agentsChanged.name,
      schema: { type: "object" },
    });
    const prefix = ["--workspace", workspace];
    const subscription = Bun.spawn(
      [host.blBin, ...prefix, "events", "stream", "--event", agentsChanged.name],
      { cwd: host.dir, env: host.env, stdout: "pipe", stderr: "pipe" },
    );
    child = subscription;
    const lines = jsonLines(subscription.stdout)[Symbol.asyncIterator]();
    expect((await lines.next()).value).toEqual({ type: "ready", events: [agentsChanged.name] });
    // A healthy subscription can be silent longer than Bun's default 10s idle timeout.
    await Bun.sleep(15_000);
    expect(subscription.exitCode).toBeNull();
    await host.bl(workspace, "node", { command: "add", title: "Not an Agents event" });
    for (const nativeSessionId of ["events-native", "another-native"]) {
      const run = z.object({ runId: z.string() }).parse(
        await host.bl(workspace, "agent", {
          command: "native",
          provider: "codex",
          nativeSessionId,
          cwd: workspace,
          event: "session-start",
          audience: "agent",
        }),
      );
      expect((await lines.next()).value).toMatchObject({
        type: "event",
        event: agentsChanged.name,
        data: { id: run.runId },
      });
    }
    const failure = await host.cli(
      [...prefix, "events", "stream", "--event", identitySessionEnded.name],
      false,
    );
    expect(String(failure)).toContain("Expected a registered after-commit event");
    expect(
      String(await host.cli([...prefix, "events", "stream", "--event", "missing"], false)),
    ).toContain("Expected a registered after-commit event");
  } finally {
    child?.kill();
    await child?.exited;
    await host.close();
  }
}, 60000);

// -- Private helpers --

async function* jsonLines(stream: ReadableStream<Uint8Array>): AsyncGenerator {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      yield JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  }
}

import assert from "node:assert/strict";
import { join } from "node:path";

import { z } from "zod";

import { selectedPairing } from "../../tests/blackbox/fixtures/executables.ts";
import {
  call,
  controls,
  createLake,
  events,
  gone,
  runnerPid,
  invoke,
  isOk,
  posts,
  release,
  start,
  until,
} from "./lifecycle-fixture.ts";
import type { Host, Trace } from "./trace.ts";

const failure = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal("botlake"), message: z.string(), type: z.literal("error") }),
});

// Go has no reply/exit observation event. Where Bun exposes one, wait for the specific
// generation's event rather than assuming an independent control pipe has already drained.
async function waitForBunEvent(host: Host, generation: string, message: string) {
  if (selectedPairing().supervisor !== "bun") return;
  const expected = z.object({ generation: z.literal(generation), message: z.literal(message) });
  await until(message, async () => {
    const lines = await Bun.file(join(host.dir, "supervisor-1.stderr")).text();
    return lines
      .split("\n")
      .slice(0, -1)
      .some((line) => expected.safeParse(JSON.parse(line)).success)
      ? true
      : null;
  });
}

async function badStops(host: Host, trace: Trace) {
  for (const name of ["invalid-stop-message", "stop-reply-read-error", "reply-while-ready"]) {
    const lake = await createLake(host, name);
    await start(host.home, lake);
    const pid = await runnerPid(host.home, name);
    try {
      if (name === "reply-while-ready") {
        const activation = controls(await events(lake))[0];
        assert.ok(activation !== undefined);
        const probe = await invoke(host, name, "unsolicited-prepared").reply;
        assert.ok(isOk(probe));
        await waitForBunEvent(host, activation.generation, 'lake sent "prepared" while ready');
      }
      const stop = await call(host.home, "lake-stop", name);
      const ok = isOk(stop);
      if (name === "reply-while-ready") {
        if (!ok) assert.match(stop.frames.join(""), /invalid lake stop message: prepared/u);
        trace.add(name, { reportedAtNextStop: !ok });
      } else {
        assert.equal(ok, false, JSON.stringify(stop));
        assert.equal(
          failure.parse(JSON.parse(stop.frames.join(""))).error.message,
          name === "invalid-stop-message"
            ? "invalid lake stop message: ready"
            : 'json: unknown field "bad_stop_field"',
        );
        trace.add(name, { killedAndReaped: gone(pid) });
      }
    } finally {
      await release(lake);
      await until(`${name} runner exit`, () => (gone(pid) ? true : null));
    }
  }
}

async function staleRoute(host: Host, trace: Trace) {
  // Hold the lifecycle lock with another member's drain. Both supervisors remove the
  // dead runner's runtime.log on exit, independent of its replacement starting.
  const victim = await createLake(host, "route");
  const blocker = await createLake(host, "barrier");
  await start(host.home, victim);
  await start(host.home, blocker);
  const event = controls(await events(victim))[0];
  assert.ok(event !== undefined);
  const log = join(host.home, "lakes", event.generation, "runtime.log");
  assert.ok(await Bun.file(log).exists());
  const crash = invoke(host, "route", "lake-death-mid-stream");
  await crash.waitForLines(2);
  const held = invoke(host, "barrier", "held-unary");
  try {
    await until("held invocation", async () => posts(await events(blocker))[0]);
    const stop = call(host.home, "lake-stop", "barrier");
    try {
      await until("blocking drain", async () =>
        controls(await events(blocker)).find((e) => e.kind === "drain"),
      );
      await release(victim);
      await crash.reply;
      await until("old run cleanup", async () => ((await Bun.file(log).exists()) ? null : true));
      await waitForBunEvent(host, event.generation, "lake withdrawn");
      const failed = await invoke(host, "route", "ping").reply;
      const { message } = failure.parse(JSON.parse(failed.frames.join(""))).error;
      const stale = message.includes(
        "response ended; request delivery uncertain and was not replayed:",
      );
      if (stale) assert.match(message, /dial unix/u);
      else assert.equal(message, "unknown workspace: route");
      trace.add("request-during-recovery", { routedToExitedMember: stale });
    } finally {
      await release(blocker);
      assert.ok(isOk(await stop));
    }
  } finally {
    await release(victim);
    await release(blocker);
    await held.reply;
  }
  await until("formerly dead member serves again", async () =>
    isOk(await invoke(host, "route", "ping").reply) ? true : null,
  );
}

export async function captureStops(host: Host, trace: Trace) {
  const lake = await createLake(host, "protocol");
  await start(host.home, lake);
  const name = "relay-result-inside-stream";
  const { frames, close } = await invoke(host, "protocol", name).reply;
  const [open, ...rest] = frames;
  assert.equal(open, `{"protocol_version":1,"request_id":"${name}","stream":true}\n`);
  if (rest.length > 0) assert.deepEqual(rest, ['{"content_type":"","ok":true,"result":42}\n']);
  trace.add(name, { open, close, terminalAfterOpener: rest.length > 0 });
  await badStops(host, trace);
  await staleRoute(host, trace);
}

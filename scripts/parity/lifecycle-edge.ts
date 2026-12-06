import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  call,
  controls,
  createLake,
  events,
  gone,
  invoke,
  isOk,
  open,
  release,
  runnerPid,
  start,
  until,
} from "./lifecycle-fixture.ts";
import type { Host, Trace } from "./trace.ts";

async function observeBefore(
  budgetMs: number,
  read: (deadline: number) => boolean | Promise<boolean>,
) {
  const deadline = performance.now() + budgetMs;
  while (performance.now() < deadline) {
    if (await read(deadline)) return performance.now() < deadline;
    await Bun.sleep(10);
  }
  return false;
}

async function activations(lake: string) {
  return controls(await events(lake)).filter((event) => event.kind === "activate");
}

async function disconnected(host: Host, trace: Trace) {
  const name = "disconnected-quiet-upstream";
  const lake = await createLake(host, name);
  await start(host.home, lake);
  const invocation = invoke(host, name, name);
  const closeEvent = async () =>
    (await events(lake)).find((event) => event.kind === "quiet-closed");
  let opener: Awaited<ReturnType<typeof invocation.disconnect>>;
  try {
    await invocation.waitForLines(1);
    opener = await invocation.disconnect();
    assert.deepEqual(opener.frames, [
      `{"protocol_version":1,"request_id":"${name}","stream":true}\n`,
    ]);
    // The first frame has been relayed and the caller has closed its connection.
    // Keep the upstream quiet for a bounded observation window, not a shutdown or drain.
    await observeBefore(1_500, async () => (await closeEvent()) !== undefined);
  } finally {
    await release(lake);
  }
  const closed = await until("quiet upstream response close", closeEvent);
  trace.add(name, { ...opener, abortedBeforeNextFrame: closed.beforeNextFrame });
}

async function hungAfterStopped(host: Host, trace: Trace) {
  const name = "hung-after-stopped";
  const lake = await createLake(host, name);
  await start(host.home, lake);
  const pid = await runnerPid(host.home, name);
  const [original] = await activations(lake);
  assert.ok(original !== undefined);
  const generation = original.generation;
  async function restart() {
    await start(host.home, lake);
    const [, replacement] = await activations(lake);
    assert.ok(replacement !== undefined);
    assert.notEqual(replacement.generation, generation);
  }
  const stop = call(host.home, "lake-stop", name);
  let finished = false;
  void stop.then(
    () => {
      finished = true;
    },
    () => {},
  );
  let reapedWithinBudget: boolean;
  try {
    const staged = await until("runner sent stopped but stayed alive", async () =>
      (await events(lake)).find((event) => event.kind === "stop-reply-sent"),
    );
    assert.equal(staged.generation, generation);
    // Bun has a 2 s grace period after stopped. Go's stop can only settle once we let
    // the runner exit. If stop returns early, prove the lease was released before the gate.
    reapedWithinBudget = await observeBefore(4_500, () => finished);
    if (reapedWithinBudget) {
      const stopped = await stop;
      assert.ok(gone(pid), `Stop replied before reaping runner ${pid}`);
      const forced = z.object({
        ok: z.literal(false),
        error: z.object({
          code: z.literal("botlake"),
          message: z.literal("lake exited during stop: signal: killed"),
        }),
      });
      forced.parse(JSON.parse(stopped.frames.join("")));
      await restart();
    }
  } finally {
    await release(lake);
  }
  if (!reapedWithinBudget) {
    const stopped = await stop;
    assert.ok(isOk(stopped), JSON.stringify(stopped));
    await restart();
  }
  trace.add(name, { reapedWithinBudget });
}

async function recovered(home: string, lake: string, deadline = performance.now() + 500) {
  const [original, replacement] = await activations(lake);
  if (replacement === undefined) return false;
  assert.ok(original !== undefined);
  assert.notEqual(replacement.generation, original.generation);
  const remainingMs = deadline - performance.now();
  if (remainingMs < 100) return false;
  const probe = await open(
    home,
    "invoke",
    "generation-ping",
    lake,
    '{"name":"generation-ping"}',
    Math.min(500, remainingMs),
  ).reply;
  if (!isOk(probe)) return false;
  const { result } = z.object({ result: z.string() }).parse(JSON.parse(probe.frames.join("")));
  return result === replacement.generation;
}

async function unintentionalExit(host: Host, trace: Trace) {
  const name = "unintentional-exit";
  const lake = await createLake(host, name);
  await start(host.home, lake);
  const activation = controls(await events(lake)).find(({ kind }) => kind === "activate");
  assert.ok(activation !== undefined);
  const { generation } = activation;
  const witness = "fixture crash log witness\n";
  const invocation = invoke(host, name, name);
  try {
    await invocation.waitForLines(2);
    assert.ok(
      (await Bun.file(join(host.home, "lakes", generation, "runtime.log")).text()).includes(
        witness,
      ),
    );
  } finally {
    await release(lake);
  }
  await invocation.reply;
  await until("crashed lake's replacement published", async () =>
    (await recovered(host.home, lake)) ? true : undefined,
  );
  // The Go socket is removed after the old run directory; Bun has archived the log by
  // publication. Wait for both barriers before checking for the exact old generation.
  const oldSocket = join(host.home, `l-${generation.slice(0, 8)}.sock`);
  await until("old lake socket removed", () =>
    lstatSync(oldSocket, { throwIfNoEntry: false }) === undefined ? true : undefined,
  );
  const archive = join(host.home, "lake-crashes");
  const logs = await readdir(archive).catch((error: unknown): string[] => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  });
  const archived = logs.find((file) => file.endsWith(`-${generation}.log`));
  const runtimeLogRetained =
    archived !== undefined && (await Bun.file(join(archive, archived)).text()).includes(witness);
  const stderr = await Bun.file(join(host.dir, "supervisor-1.stderr")).text();
  const exitLogged = stderr.split("\n").some((line) => {
    if (!line.startsWith("{")) return false;
    return z
      .object({
        level: z.literal("ERROR"),
        message: z.literal("lake member exited"),
        generation: z.literal(generation),
        code: z.literal(23),
      })
      .safeParse(JSON.parse(line)).success;
  });
  trace.add(name, { runtimeLogRetained, exitLogged });
}

async function redirect(host: Host, trace: Trace) {
  const lake = await createLake(host, "redirect");
  await start(host.home, lake);
  const response = await invoke(host, "redirect", "redirect").reply;
  const followupRequests = (await events(lake)).filter(
    ({ kind }) => kind === "redirect-followup",
  ).length;
  assert.ok(followupRequests <= 1, `Redirect followed ${followupRequests} times`);
  assert.equal(isOk(response), false);
  const verdict = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
  assert.deepEqual(verdict.parse(JSON.parse(response.frames.join(""))).error, {
    code: "botlake",
    message:
      "response ended; request delivery uncertain and was not replayed: lake rejected invocation: fixture redirect",
  });
  trace.add("redirect", { ...response, followupRequests });
}

const installWrapper = `#!/bin/sh
set -eu
if [ "$#" -ne 2 ] || [ "$1" != install ] || [ "$2" != --no-progress ]; then
  exec "$PARITY_REAL_BUN" "$@"
fi
case "$PARITY_INSTALL" in
  verbose)
    printf 'fixture install stdout\\n'
    /bin/cat flood.txt
    printf 'fixture install stderr\\n' >&2
    ;;
  held)
    : > install-entered
    i=0
    while [ ! -f ../release ] && [ "$i" -lt 150 ]; do
      /bin/sleep 0.1
      i=$((i+1))
    done
    test -f ../release
    : > install-finished
    ;;
  *) exit 91 ;;
esac
`;

async function installCases(host: Host, trace: Trace) {
  const bin = join(host.dir, "installer-bin");
  const home = join(host.dir, "i");
  await mkdir(bin);
  await mkdir(home);
  await writeFile(join(bin, "bun"), installWrapper, { mode: 0o700 });
  const env = { PATH: bin, PARITY_REAL_BUN: process.execPath };
  const supervisor = await host.startSupervisor({ ...host.env, ...env, BL_HOME: home });
  const runInstall = (lake: string, mode: "verbose" | "held") =>
    open(
      home,
      "lake-install-start",
      mode,
      lake,
      JSON.stringify({ env: { ...env, PARITY_INSTALL: mode } }),
    ).reply;
  try {
    const verbose = await createLake(host, "verbose-install");
    const limit = 1024 * 1024;
    const flood = "X".repeat(limit + 512) + "\n";
    await writeFile(join(verbose, ".botlake", "flood.txt"), flood);
    const installed = await runInstall(verbose, "verbose");
    assert.ok(isOk(installed), `Verbose install failed: ${installed.frames[0]?.slice(0, 1000)}`);
    const [frame] = installed.frames;
    assert.ok(frame !== undefined);
    const { diagnostics } = z.object({ diagnostics: z.string() }).parse(JSON.parse(frame));
    const marker = /\n\[botlake: install output truncated; omitted ([0-9]+) bytes\]\n/u.exec(
      diagnostics,
    );
    const full = `fixture install stdout\n${flood}fixture install stderr\n`;
    if (marker === null) {
      assert.equal(diagnostics, full);
    } else {
      const prefix = diagnostics.slice(0, marker.index);
      const suffix = diagnostics.slice(marker.index + marker[0].length);
      const omitted = Number(marker[1]);
      assert.ok(Number.isSafeInteger(omitted) && omitted > 0);
      assert.ok(prefix.startsWith("fixture install stdout\n") && full.startsWith(prefix));
      assert.ok(suffix.endsWith("fixture install stderr\n") && full.endsWith(suffix));
      assert.ok(Buffer.byteLength(diagnostics) <= limit);
      assert.equal(
        Buffer.byteLength(prefix) + omitted + Buffer.byteLength(suffix),
        Buffer.byteLength(full),
      );
    }
    trace.add("verbose-install", { diagnosticsElided: marker !== null });

    const other = await createLake(host, "install-sibling");
    await start(home, other);
    const held = await createLake(host, "install-held");
    const installing = runInstall(held, "held");
    try {
      await until("installer reached its hold point", async () =>
        (await Bun.file(join(held, ".botlake", "install-entered")).exists()) ? true : undefined,
      );
      const crash = open(
        home,
        "invoke",
        "install-sibling-crash",
        other,
        '{"name":"lake-death-mid-stream"}',
      );
      await crash.waitForLines(2);
      await release(other);
      await crash.reply;
      const recoveredBeforeInstallCompleted = await observeBefore(2_500, (deadline) =>
        recovered(home, other, deadline),
      );
      assert.equal(await Bun.file(join(held, ".botlake", "install-finished")).exists(), false);
      trace.add("unrelated-lake-during-install", { recoveredBeforeInstallCompleted });
    } finally {
      await release(other);
      await release(held);
    }
    assert.ok(isOk(await installing));
    await until("sibling recovery after releasing the installer", async () =>
      (await recovered(home, other)) ? true : undefined,
    );
  } finally {
    await supervisor.stop();
  }
}

export async function captureEdge(host: Host, trace: Trace) {
  await disconnected(host, trace);
  await hungAfterStopped(host, trace);
  await unintentionalExit(host, trace);
  await installCases(host, trace);
  await redirect(host, trace);
}

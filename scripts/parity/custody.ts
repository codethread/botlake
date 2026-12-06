import { chmod, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { captureSignalTables } from "./custody-signals.ts";
import type { Host, Trace } from "./trace.ts";

// Only read the fields needed to drive the next step; the complete frame stays on the trace.
const record = z.object({
  handle: z.string(),
  phase: z.enum(["starting", "running", "terminal"]),
  output: z.object({ stdout_ref: z.string(), stderr_ref: z.string() }),
});
const recordFrame = z.object({ ok: z.literal(true), result: record });
const rejectedLaunch = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal("botlake"), message: z.string(), type: z.literal("error") }),
});
const launchResponse = z.discriminatedUnion("ok", [recordFrame, rejectedLaunch]);
const childPid = z.coerce.number().int().positive();
type Fact = z.infer<typeof record>;

function readFact(frame: string): Fact {
  return recordFrame.parse(JSON.parse(frame)).result;
}

async function eventually<T>(
  description: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
) {
  const deadline = performance.now() + 5000;
  do {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function output({ output: { stdout_ref, stderr_ref } }: Fact) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return {
    stdout: decoder.decode(await Bun.file(stdout_ref).arrayBuffer()),
    stderr: decoder.decode(await Bun.file(stderr_ref).arrayBuffer()),
  };
}

async function entry(path: string) {
  try {
    const stat = await lstat(path);
    return stat.isSocket() ? "socket" : stat.isFile() ? "file" : "other";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "ENOENT";
    throw error;
  }
}

function presence(pid: number) {
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return "ESRCH";
    throw error;
  }
}

// Each child is bounded even if the supervisor fails to cancel it. The stdout marker is
// emitted after installing the TERM disposition, so none of the cases race child startup.
const parked = [
  "/bin/sh",
  "-c",
  'printf "diagnostic\\n" >&2; printf "ready\\n"; exec /bin/sleep 30',
];
const ignoresTerm = [
  "/bin/sh",
  "-c",
  `trap '' TERM
printf 'ignoring TERM\n' >&2
printf 'ready\n'
exec /bin/sleep 30`,
];
const withGrandchild = [
  "/bin/sh",
  "-c",
  `(
  trap '' TERM
  printf 'grandchild ready\n' >&2
  exec /bin/sleep 30
) &
printf '%s\n' "$!" > "$1"
printf 'ready\n'
exec /bin/sleep 30`,
];
const stopsOnTerm = [
  "/bin/sh",
  "-c",
  `/bin/sleep 30 &
sleeper=$!
trap 'wait "$sleeper" 2>/dev/null; printf "received TERM\\n"; exit 37' TERM
printf '%s\n' "$$" > "$1"
printf 'ready\n'
wait "$sleeper" 2>/dev/null`,
];

export async function capture(host: Host, trace: Trace): Promise<void> {
  function recordCase(name: string, fields: Record<string, unknown>) {
    const { output: bytes, ...metadata } = fields;
    trace.add(name, {
      ...trace.coordinates(metadata),
      ...(bytes === undefined ? {} : { output: bytes }),
    });
  }
  const workspace = await host.workspace("custody", []);
  await host.botlake(["lake", "start", "--workspace", workspace]);

  const wire = (operation: string, payload: object) =>
    host.wire(
      `${JSON.stringify({ protocol_version: 1, request_id: "custody", operation, workspace, payload })}\n`,
    );
  async function launched(frame: string) {
    const fact = readFact(frame);
    // Only read files within this fixture's custody store, also after resolving symlinks.
    for (const file of Object.values(fact.output)) {
      if (!(await realpath(file)).startsWith(join(host.home, "processes") + "/"))
        throw new Error(`Output ref outside disposable custody store: ${file}`);
    }
    return fact;
  }
  const owner = "parity-owner";
  const launch = (key: string, argv: string[], env?: Record<string, string>) =>
    wire("process.launch", { owner, key, launch_spec: { argv, cwd: workspace, env } });
  const get = (handle: string) => wire("process.get", { handle });
  const cancel = (handle: string, selectedOwner = owner) =>
    wire("process.cancel", { owner: selectedOwner, handle });
  const acknowledge = (handle: string) => wire("process.acknowledge", { owner, handle });

  const waitForPhase = (handle: string, phase: Fact["phase"]) =>
    eventually(
      `${handle} to become ${phase}`,
      () => get(handle),
      (frame) => readFact(frame).phase === phase,
    );

  async function running(key: string, argv: string[], env?: Record<string, string>) {
    const started = await launch(key, argv, env);
    const fact = await launched(started);
    const frame = await waitForPhase(fact.handle, "running");
    await eventually(
      `${key} readiness marker`,
      () => Bun.file(fact.output.stdout_ref).text(),
      (text) => text === "ready\n",
    );
    return { started, frame, fact };
  }

  const graceful = await running("graceful", parked);
  recordCase("graceful-stop", {
    launch: graceful.started,
    before: graceful.frame,
    cancel: await cancel(graceful.fact.handle),
    repeatCancel: await cancel(graceful.fact.handle),
    output: await output(graceful.fact),
  });

  const forced = await running("forced", ignoresTerm);
  recordCase("forced-stop", {
    launch: forced.started,
    before: forced.frame,
    cancel: await cancel(forced.fact.handle),
    output: await output(forced.fact),
  });

  const grandchildPidPath = join(host.dir, "grandchild.pid");
  const tree = await running("tree", [...withGrandchild, "sh", grandchildPidPath]);
  await eventually(
    "grandchild readiness marker",
    () => Bun.file(tree.fact.output.stderr_ref).text(),
    (text) => text === "grandchild ready\n",
  );
  const pid = childPid.parse(await Bun.file(grandchildPidPath).text());
  const descendantBefore = presence(pid);
  const treeCancel = await cancel(tree.fact.handle);
  recordCase("grandchild-outliving-leader", {
    launch: tree.started,
    before: tree.frame,
    grandchild: { pid, before: descendantBefore, after: presence(pid) },
    cancel: treeCancel,
    output: await output(tree.fact),
  });

  const missingPath = join(workspace, "missing-command");
  const nonExecutablePath = join(workspace, "non-executable-command");
  await Bun.write(nonExecutablePath, "#!/bin/sh\nexit 0\n");
  await chmod(nonExecutablePath, 0o600);
  for (const { key, path } of [
    { key: "missing", path: missingPath },
    { key: "non-executable", path: nonExecutablePath },
  ]) {
    const failed = await launch(key, [path]);
    const fact = await launched(failed);
    recordCase(`launch-${key}`, {
      launch: failed,
      retained: await get(fact.handle),
      output: await output(fact),
    });
  }

  const repeated = await running("repeat", parked);
  recordCase("repeated-launch", {
    launch: repeated.started,
    before: repeated.frame,
    sameSpec: await launch("repeat", parked),
    differentSpec: await launch("repeat", ["/bin/false"]),
    retained: await get(repeated.fact.handle),
    cancel: await cancel(repeated.fact.handle),
  });

  // Go compares values looked up by key but treats both an absent key and an
  // explicitly empty value as "". Equal map lengths hide this substitution.
  const envKey = "missing-versus-empty-env";
  const firstEnv = await running(envKey, parked, { BOTLAKE_CUSTODY_PARITY_A: "" });
  const retry = await launch(envKey, parked, { BOTLAKE_CUSTODY_PARITY_B: "" });
  const disposition = launchResponse.parse(JSON.parse(retry));
  if (
    disposition.ok
      ? retry !== firstEnv.frame
      : !disposition.error.message.includes("different launch spec")
  )
    throw new Error(`Unexpected conflicting env launch reply: ${retry}`);
  recordCase(envKey, {
    launch: firstEnv.started,
    before: firstEnv.frame,
    sameLaunchAccepted: disposition.ok,
    retained: await get(firstEnv.fact.handle),
    cancel: await cancel(firstEnv.fact.handle),
  });

  const fenced = await running("fenced", parked);
  recordCase("cancel-wrong-owner", {
    launch: fenced.started,
    before: fenced.frame,
    cancel: await cancel(fenced.fact.handle, "other-owner"),
    listOther: await wire("process.list-owned", { owner: "other-owner" }),
    retained: await get(fenced.fact.handle),
    cancelAsOwner: await cancel(fenced.fact.handle),
  });

  const release = join(host.dir, "custody-release");
  const waitsForRelease = [
    "/bin/sh",
    "-c",
    `printf 'ready\n'
i=0
while [ ! -f "$1" ]; do
  i=$((i + 1))
  [ "$i" -lt 150 ] || exit 97
  /bin/sleep 0.1
done
printf 'finished\n'
printf 'retained diagnostic\n' >&2
exit 143`,
    "sh",
    release,
  ];
  const completed = await running("acknowledge", waitsForRelease);
  const handle = completed.fact.handle;
  const premature = await acknowledge(handle);
  await Bun.write(release, "finish\n");
  const terminal = await waitForPhase(handle, "terminal");
  const retainedOutput = await output(completed.fact);
  const acknowledged = await acknowledge(handle);
  recordCase("acknowledge-then-relaunch", {
    launch: completed.started,
    premature,
    terminal,
    output: retainedOutput,
    acknowledge: acknowledged,
    outputAfterAck: {
      stdout: await entry(completed.fact.output.stdout_ref),
      stderr: await entry(completed.fact.output.stderr_ref),
    },
    getAfterAck: await get(handle),
    relaunch: await launch("acknowledge", waitsForRelease),
  });

  const shutdownPidPath = join(host.dir, "shutdown.pid");
  const shutdown = await running("shutdown", [...stopsOnTerm, "sh", shutdownPidPath]);
  const shutdownPid = childPid.parse(await Bun.file(shutdownPidPath).text());
  const socket = join(host.home, "botlake.sock");
  const socketBefore = await entry(socket);
  const childBefore = presence(shutdownPid);
  await host.stopSupervisor();
  recordCase("shutdown", {
    launch: shutdown.started,
    before: shutdown.frame,
    child: { pid: shutdownPid, before: childBefore, after: presence(shutdownPid) },
    socket: { before: socketBefore, after: await entry(socket) },
    output: await output(shutdown.fact),
  });

  await captureSignalTables(host, trace);
}

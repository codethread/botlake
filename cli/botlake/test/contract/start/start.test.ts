import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureEnv } from "../../fixtures/home.ts";

const tmp = tmpdir();
const compiledProbe = process.env["BOTLAKE_START_PROBE"];
const fixture =
  compiledProbe === undefined
    ? [process.execPath, join(import.meta.dir, "probe.ts")]
    : [compiledProbe];

async function probe(
  mode: string,
  trigger?: (control: {
    readonly home: string;
    readonly request: (action: string) => Promise<void>;
    readonly signal: (signal: NodeJS.Signals) => void;
    readonly waitFor: (event: string) => Promise<void>;
  }) => void | Promise<void>,
) {
  await mkdir(tmp, { recursive: true });
  const home = await mkdtemp(join(tmp, "start-"));
  const env = fixtureEnv(home, { TMPDIR: tmp });
  const tracePath = join(home, "trace");
  await writeFile(tracePath, "");
  const live = Bun.spawn([process.execPath, "-e", "await Bun.sleep(15000)"], {
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  const child = Bun.spawn([...fixture, mode, String(live.pid)], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const watchdog = setTimeout(() => {
    child.kill("SIGKILL");
  }, 4000);
  const stderr = new Response(child.stderr).text();
  try {
    const socket = join(home, "botlake.sock");
    if (trigger === undefined) {
      expect(await new Response(child.stdout).text()).toBe("");
    } else {
      const ready = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let stdout = "";
      while (!stdout.endsWith("\n")) {
        const read = await ready.read();
        if (read.done) throw new Error(`probe did not become ready: ${await stderr}`);
        stdout += read.value;
      }
      expect(stdout).toBe('{"ready":true}\n');
      expect(statSync(socket).mode & 0o777).toBe(0o600);
      await trigger({
        home,
        request: (action) =>
          new Promise<void>((resolve, reject) => {
            const client = createConnection(socket, () => {
              client.end(`${action}\n`, resolve);
            });
            client.on("error", reject);
          }),
        signal: (signal) => {
          child.kill(signal);
        },
        waitFor: async (event) => {
          for (let i = 0; i < 200; i++) {
            if ((await readFile(tracePath, "utf8")).split("\n").includes(event)) return;
            await Bun.sleep(5);
          }
          throw new Error(`probe never reached ${event}`);
        },
      });
    }
    const began = performance.now();
    const code = await child.exited;
    const waitedMs = performance.now() - began;
    expect(live.exitCode).toBeNull();
    expect(live.signalCode).toBeNull();
    const logs: unknown[] = (await stderr)
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    const trace = (await readFile(tracePath, "utf8")).trim().split("\n").filter(Boolean);
    return { code, home, logs, livePid: live.pid, trace, waitedMs, socketLeft: existsSync(socket) };
  } finally {
    clearTimeout(watchdog);
    child.kill("SIGKILL");
    live.kill("SIGKILL");
    await Promise.all([child.exited, live.exited]);
    await rm(home, { recursive: true, force: true });
  }
}

function expectFatal(result: Awaited<ReturnType<typeof probe>>, reason: string) {
  expect(result.code).toBe(1);
  expect(result.socketLeft).toBe(true);
  expect(result.logs).toContainEqual(
    expect.objectContaining({
      level: "FATAL",
      message: "supervisor failed; exiting without draining lakes",
    }),
  );
  expect(JSON.stringify(result.logs)).toContain(reason);
  expect(result.logs).toContainEqual(
    expect.objectContaining({
      message: "live custody handle",
      handle: "h1",
      pid: result.livePid,
      pgid: result.livePid,
      owner: "owner",
      key: "key",
      stdoutPath: join(result.home, "out"),
      stderrPath: join(result.home, "err"),
    }),
  );
}

test.each([
  ["fatal", "registry defect"],
  ["listener-fatal", "listener handler failed"],
])("%s reports live custody and does not start orderly shutdown", async (action, reason) => {
  const result = await probe("clean", ({ request }) => request(action));
  expectFatal(result, reason);
  expect(result.trace).toEqual(["refuse starts"]);
});

test("a listener failure reported during bind suppresses ready", async () => {
  const result = await probe("bind-failure");
  expectFatal(result, "listener failed during bind");
  expect(result.trace).toEqual(["refuse starts"]);
});

test("replacing the instance lock's path is supervisor-fatal", async () => {
  const result = await probe("clean", async ({ home }) => {
    const lock = join(home, "botlake.lock");
    await rename(lock, `${lock}.old`);
    await writeFile(lock, "replacement");
  });
  expectFatal(result, "lost the instance lock");
  expect(result.trace).toEqual(["refuse starts"]);
});

test("lock loss after bind but before ready exits without leaking a listener", async () => {
  const result = await probe("pre-ready-lock-loss");
  expectFatal(result, "lost the instance lock");
  expect(result.trace).toEqual(["refuse starts"]);
});

test("a defect after ready exits without running orderly finalizers", async () => {
  const result = await probe("defect", ({ request }) => request("stop"));
  expectFatal(result, "defect in shutdown");
  expect(result.trace).toEqual(["shutdown", "refuse starts"]);
});

test("a fatal notification does not wait for a blocked drain", async () => {
  const result = await probe("hang", async ({ signal, waitFor, request }) => {
    signal("SIGTERM");
    await waitFor("shutdown");
    await request("fatal");
  });
  expectFatal(result, "registry defect");
  expect(result.trace).toEqual(["shutdown", "refuse starts"]);
});

test("listener failure is still fatal while socket teardown is held", async () => {
  const result = await probe("hold-close", async ({ signal, waitFor, request }) => {
    signal("SIGTERM");
    await waitFor("listener close");
    await request("listener-fatal");
  });
  expectFatal(result, "listener handler failed");
  expect(result.trace).toEqual(["shutdown", "listener close", "refuse starts"]);
});

test("lock replacement is still fatal while socket teardown is held", async () => {
  const result = await probe("hold-close", async ({ home, signal, waitFor }) => {
    signal("SIGTERM");
    await waitFor("listener close");
    const lock = join(home, "botlake.lock");
    await rename(lock, `${lock}.old`);
    await writeFile(lock, "replacement");
  });
  expectFatal(result, "lost the instance lock");
  expect(result.trace).toEqual(["shutdown", "listener close", "refuse starts"]);
});

test("a diagnostic defect does not prevent the fatal exit", async () => {
  const result = await probe("report-defect", ({ request }) => request("fatal"));
  expectFatal(result, "registry defect");
  expect(JSON.stringify(result.logs)).toContain("could not report live custody");
  expect(result.trace).toEqual(["refuse starts"]);
});

test("a blocked report fences new requests and still exits", async () => {
  const result = await probe("report-hold", async ({ request, waitFor }) => {
    await request("admission-probe");
    await waitFor("request admitted");
    await request("fatal");
    await waitFor("reporting");
    await request("admission-probe");
  });
  expectFatal(result, "registry defect");
  expect(JSON.stringify(result.logs)).toContain("could not report live custody");
  expect(result.trace).toEqual(["request admitted", "refuse starts", "reporting"]);
});

test("an uninterruptible fatal census and a stalled logger share one hard exit budget", async () => {
  const result = await probe("wedged-report", ({ request }) => request("fatal"));
  expect(result.code).toBe(1);
  expect(result.socketLeft).toBe(true);
  expect(result.trace).toEqual(["refuse starts", "wedged report"]);
});

test("the socket is private and the inherited umask is restored before ready", async () => {
  const result = await probe("check-umask", ({ signal }) => {
    signal("SIGTERM");
  });
  expect(result.code).toBe(0);
  expect(result.trace).toEqual([
    "private socket, restored umask",
    "shutdown",
    "listener close",
    "lock close",
  ]);
});

test("the first termination signal shuts down in order without reporting intentional lock release", async () => {
  const result = await probe("lease-close-hold", ({ signal }) => {
    signal("SIGTERM");
  });
  expect(result.code).toBe(0);
  expect(result.trace).toEqual(["shutdown", "listener close", "lock close"]);
  expect(result.socketLeft).toBe(false);
});

test("a second signal fences even a drain released while its diagnostic is flushing", async () => {
  const result = await probe("release-during-flush", async ({ signal, waitFor }) => {
    signal("SIGTERM");
    await waitFor("shutdown");
    signal("SIGINT");
  });
  expect(result.code).toBe(1);
  expect(result.trace).toEqual(["shutdown"]);
  expect(result.socketLeft).toBe(true);
  expect(result.logs).toContainEqual(
    expect.objectContaining({
      message: "second termination signal; exiting without orderly shutdown",
      signal: "SIGINT",
      members: [{ state: "draining" }],
    }),
  );
});

test("orderly exit gives a blocked exporter and stderr one shared deadline", async () => {
  const result = await probe("trace-flush", async ({ signal, waitFor }) => {
    signal("SIGTERM");
    await waitFor("trace flush");
  });
  expect(result.code).toBe(0);
  expect(result.socketLeft).toBe(false);
  expect(result.trace).toEqual([
    "shutdown",
    "listener close",
    "lock close",
    "trace flush",
    "trace scope close",
  ]);
  expect(result.waitedMs).toBeGreaterThan(1_700);
  // Allow event loop jitter without allowing a fresh two seconds after the 200 ms trace wait.
  expect(result.waitedMs).toBeLessThan(2_150);
});

test("second signal takes exit ownership while the exporter is flushing", async () => {
  const result = await probe("trace-flush", async ({ signal, waitFor }) => {
    signal("SIGTERM");
    await waitFor("trace flush");
    signal("SIGINT");
  });
  expect(result.code).toBe(1);
  expect(result.trace).toEqual(["shutdown", "listener close", "lock close", "trace flush"]);
  expect(result.waitedMs).toBeLessThan(200);
});

// Any value refuses, including the ones Bun may read as off: the supervisor does not guess.
test.each(["1", "0", ""])(
  "start refuses a defined orphan watchdog variable (%p) before taking the instance lock",
  async (value) => {
    await mkdir(tmp, { recursive: true });
    const home = await mkdtemp(join(tmp, "start-"));
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../../../src/entrypoints/main.ts"), "start"],
        {
          env: fixtureEnv(home, { TMPDIR: tmp, BUN_FEATURE_FLAG_NO_ORPHANS: value }),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("BUN_FEATURE_FLAG_NO_ORPHANS is defined");
      expect(existsSync(join(home, "botlake.lock"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

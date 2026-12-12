import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { assertFixtureHome, fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { builtCli } from "./fixtures/executables.ts";

// Fill through a separate open file description. The supervisor inherits a BLOCKING writer.
function fill(fifo: string) {
  const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    const chunk = Buffer.alloc(4096);
    for (const size of [chunk.length, 1]) {
      try {
        for (;;) writeSync(writer, chunk, 0, size);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) throw error;
      }
    }
  } finally {
    closeSync(writer);
  }
}

async function malformed(home: string): Promise<unknown> {
  const client = createConnection(join(home, "botlake.sock"));
  const chunks: Buffer[] = [];
  try {
    client.write("not json\n");
    for await (const data of client) chunks.push(z.instanceof(Buffer).parse(data));
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    client.destroy();
  }
}

const logging = z.object({
  logging: z.object({
    droppedLines: z.number(),
    lastWriteError: z.string().nullable(),
    bufferedBytes: z.number(),
  }),
});

async function checkLogging(mode: string, inspect: () => Promise<unknown>) {
  let snapshot = logging.parse(await inspect()).logging;
  if (mode === "stalled") {
    expect(snapshot.bufferedBytes).toBeGreaterThan(0);
    return;
  }
  while (snapshot.bufferedBytes > 0) {
    await Bun.sleep(10);
    snapshot = logging.parse(await inspect()).logging;
  }
  // Includes the startup audience warning, the ready log and the request warning.
  expect(snapshot.droppedLines).toBe(3);
  expect(snapshot.lastWriteError).toContain("EPIPE");
}

test.each(["closed", "stalled"])(
  "Bun supervisor keeps serving with %s stderr reader",
  async (mode) => {
    const binary = join(await builtCli(), "botlake");
    const home = await mkdtemp(join(tmpdir(), "log-pipe-"));
    const fifo = join(home, "stderr");
    const env = fixtureEnv(home, { BL_AUDIENCE: "test" });
    async function admin(command: string): Promise<unknown> {
      const child = Bun.spawn([binary, command], { env, stdout: "pipe", stderr: "inherit" });
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      return JSON.parse(output);
    }
    try {
      execFileSync("mkfifo", [fifo]);
      const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      const writer = openSync(fifo, constants.O_WRONLY);
      try {
        if (mode === "stalled") fill(fifo);
        else closeSync(reader);
        const child = Bun.spawn([binary, "start"], { env, stdout: "pipe", stderr: writer });
        const watchdog = setTimeout(() => {
          child.kill("SIGKILL");
        }, 8000);
        try {
          const ready = await child.stdout.getReader().read();
          expect(new TextDecoder().decode(ready.value)).toBe('{"ready":true}\n');
          expect(await malformed(home)).toMatchObject({ ok: false, error: { code: "botlake" } });
          await checkLogging(mode, () => admin("inspect"));
          const status = await admin("status");
          expect(status).not.toHaveProperty("logging");
          assertFixtureHome(status, home, child.pid);
          await admin("stop");
          expect(await child.exited).toBe(0);
        } finally {
          clearTimeout(watchdog);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      } finally {
        closeSync(writer);
        if (mode === "stalled") closeSync(reader);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  300_000,
);

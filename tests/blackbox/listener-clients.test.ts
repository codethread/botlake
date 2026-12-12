import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { listenForClients } from "../../cli/botlake/test/fakes/listener-fixture.ts";
import { fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { botlakeCall, botlakeServices } from "../../packages/core/src/compat-r1.ts";
import { builtCli } from "./fixtures/executables.ts";

const requestSchema = z.object({
  protocol_version: z.literal(1),
  request_id: z.uuid(),
  operation: z.enum(["invoke", "process.list-owned"]),
  workspace: z.string(),
  cwd: z.string(),
  payload: z.looseObject({ name: z.string().optional(), input: z.unknown().optional() }),
});
const frame = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);

test("Unix listener replies to Rust bl and Core clients without waiting for request EOF", async () => {
  const bl = join(await builtCli(), "bl");
  const home = await mkdtemp(join(tmpdir(), "bl-listener-"));
  try {
    const path = join(home, "botlake.sock");
    const workspace = "sample";
    const events = ["nodes.changed"];
    const ready = { type: "ready" as const, events };
    const failure = Promise.withResolvers<never>();
    const listener = await listenForClients(
      path,
      async (line, reply) => {
        const request = requestSchema.parse(JSON.parse(new TextDecoder().decode(line)));
        expect(request).toMatchObject({
          workspace: request.operation === "process.list-owned" ? home : workspace,
          cwd: home,
        });

        // A client awaiting an operation must keep its write half open until the reply.
        await Bun.sleep(100);
        const client = request.payload.name ?? request.operation;
        expect(reply.hasReadEOF(), `${client} sent EOF before the reply`).toBe(false);

        if (request.operation === "process.list-owned") {
          expect(request.payload).toEqual({ owner: "fixture" });
          await reply.write(frame({ ok: true, result: [] }));
        } else if (request.payload.name === "events") {
          expect(request.payload.input).toEqual({ command: "stream", events });
          await reply.write(
            frame({ protocol_version: 1, request_id: request.request_id, stream: true }),
          );
          await reply.write(frame(ready));
        } else if (request.payload.name === "rust-ping") {
          expect(request.payload.input).toEqual({});
          await reply.write(frame({ ok: true, result: "rust reply" }));
        } else if (request.payload.name === "core-ping") {
          await reply.write(frame({ ok: true, result: "core reply" }));
        } else {
          throw new Error(`Unexpected listener request: ${client}`);
        }
      },
      failure.reject,
    );

    const abort = new AbortController();
    const signal = abort.signal;
    const watched = botlakeServices(path, home).peers.watch(workspace, events, signal);
    const watcher = watched[Symbol.asyncIterator]();
    const timeout = setTimeout(() => {
      failure.reject(new Error("Listener clients did not finish"));
    }, 10_000);
    try {
      const child = Bun.spawn([bl, "--workspace", workspace, "--input", "{}", "rust-ping"], {
        cwd: home,
        env: fixtureEnv(home, { HOME: home, PWD: home }),
        signal,
        killSignal: "SIGKILL",
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const [code, stdout, stderr, call, owned, peer] = await Promise.race([
          failure.promise,
          Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            botlakeCall(
              path,
              { operation: "invoke", workspace, cwd: home, payload: { name: "core-ping" } },
              signal,
            ),
            botlakeServices(path, home).processes.listOwned("fixture"),
            watcher.next(),
          ]),
        ]);
        expect(stderr).toBe("");
        expect(code).toBe(0);
        expect(stdout).toBe('"rust reply"\n');
        expect(call).toBe("core reply");
        expect(owned).toEqual([]);
        expect(peer).toEqual({ done: false, value: ready });
      } finally {
        abort.abort();
        await child.exited;
      }
    } finally {
      clearTimeout(timeout);
      await listener.close();
      await watcher.return?.();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 300_000);

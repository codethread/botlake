import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { source, requestLine, system } from "./fixtures/system.ts";
import { connectWire } from "./fixtures/wire-client.ts";

const controlReply = z.object({ ok: z.boolean() });

test("pooled calls sharing a request ID stay separate through disconnect and reuse", async () => {
  const host = await system();
  const socket = join(host.dir, "worker-host.sock");
  const worker = Bun.spawn(
    [
      process.execPath,
      join(source, "packages/core/src/runtime/host.ts"),
      socket,
      join(host.home, "botlake.sock"),
    ],
    {
      env: host.env,
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  const sockets: Array<ReturnType<typeof connectWire>["socket"]> = [];
  const send = (type: string, body: unknown) => {
    const client = connectWire(socket, requestLine({ type, body }));
    sockets.push(client.socket);
    return client;
  };
  const release = Bun.file(join(host.dir, "release-worker"));
  const finishReplacement = Bun.file(join(host.dir, "finish-replacement"));
  try {
    const workspace = await host.workspace("legacy-worker", ["./ops.js"]);
    const parked = Bun.file(join(workspace, "parked"));
    await Bun.write(
      join(workspace, "ops.js"),
      `
import { existsSync, writeFileSync } from "node:fs";
import { defineOp } from "@botlake/core";
import { z } from "zod";
export default { name: "legacy-worker", activate(ctx) {
  ctx.register(defineOp({ name: "held", input: z.string(), output: z.string(), stream: true,
    async *handler(name) {
      yield name;
      if (name === "first") {
        writeFileSync(${JSON.stringify(parked.name)}, "parked");
        // Polling bound: the test releases this latch; the limit only ends a run that never does.
        const until = performance.now() + 30_000;
        const latch = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(${JSON.stringify(release.name)})) {
          if (performance.now() > until) throw new Error("Worker fixture timed out");
          Atomics.wait(latch, 0, 0, 10);
        }
      }
      if (name === "replacement") {
        while (!existsSync(${JSON.stringify(finishReplacement.name)})) await Bun.sleep(10);
      }
      yield name + " second item";
    }
  }));
}};`,
    );
    await Bun.write(
      join(workspace, ".botlake/package.json"),
      JSON.stringify({ botlake: { name: "legacy-worker", extensions: ["./ops.js"] } }),
    );
    await present(Bun.file(socket));
    const start = send("/control", { action: "start", workspace });
    expect(controlReply.parse(JSON.parse(await start.finished))).toEqual({ ok: true });
    const invoke = (input: string) =>
      send("/invoke", { workspace, request_id: "reuse", name: "held", input });
    const first = invoke("first");
    expect(decode(await first.twoLines)[1]).toBe("first");
    await present(parked);
    first.socket.destroy();
    await first.finished;
    // Give the host (not the blocked worker) a turn to retire the first connection.
    expect(
      controlReply.parse(JSON.parse(await send("/control", { action: "status" }).finished)).ok,
    ).toBe(true);
    const replacement = invoke("replacement");
    await replacement.sent;
    // The worker can send a late frame for the departed call before it reads the replacement.
    await Bun.write(release, "go");
    const opener = { protocol_version: 1, request_id: "reuse", stream: true };
    const terminal = {
      protocol_version: 1,
      request_id: "reuse",
      done: true,
      success: true,
      result: null,
    };
    expect(decode(await replacement.twoLines)).toEqual([opener, "replacement"]);
    // Keep replacement open while another connection completes with the same request ID.
    const concurrent = invoke("concurrent");
    expect(decode(await concurrent.finished)).toEqual([
      opener,
      "concurrent",
      "concurrent second item",
      terminal,
    ]);
    await Bun.write(finishReplacement, "go");
    expect(decode(await replacement.finished)).toEqual([
      opener,
      "replacement",
      "replacement second item",
      terminal,
    ]);
  } finally {
    await Bun.write(release, "go");
    await Bun.write(finishReplacement, "go");
    for (const client of sockets) client.destroy();
    worker.kill("SIGTERM");
    await worker.exited;
    await host.close();
  }
}, 60_000);

async function present(file: ReturnType<typeof Bun.file>) {
  // Polling bound: generous because a passing poll costs only the time the file takes.
  const until = performance.now() + 30_000;
  while (
    !(await file.stat().then(
      () => true,
      () => false,
    ))
  ) {
    if (performance.now() > until) throw new Error(`Fixture did not create ${file.name}`);
    await Bun.sleep(10);
  }
}

function decode(text: string): unknown[] {
  return text.trim() === ""
    ? []
    : text
        .trim()
        .split("\n")
        .map((line) => z.json().parse(JSON.parse(line)));
}

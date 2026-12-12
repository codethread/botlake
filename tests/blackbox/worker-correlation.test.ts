import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { source, requestLine, system } from "./fixtures/system.ts";
import { connectWire } from "./fixtures/wire-client.ts";

const controlReply = z.object({ ok: z.boolean() });

test("old worker frames cannot end a replacement socket that reuses the request ID", async () => {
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
        const until = performance.now() + 5000;
        const latch = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(${JSON.stringify(release.name)})) {
          if (performance.now() > until) throw new Error("Worker fixture timed out");
          Atomics.wait(latch, 0, 0, 10);
        }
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
    const duplicate = invoke("duplicate");
    expect(JSON.parse(await duplicate.finished)).toMatchObject({
      ok: false,
      error: { code: "request", message: "Duplicate active request ID" },
    });
    // The old worker can now send a stale end with the same public id, before ever reading B.
    await Bun.write(release, "go");
    expect(decode(await replacement.finished)).toEqual([
      { protocol_version: 1, request_id: "reuse", stream: true },
      "replacement",
      "replacement second item",
      { protocol_version: 1, request_id: "reuse", done: true, success: true, result: null },
    ]);
  } finally {
    await Bun.write(release, "go");
    for (const client of sockets) client.destroy();
    worker.kill("SIGTERM");
    await worker.exited;
    await host.close();
  }
}, 60_000);

async function present(file: ReturnType<typeof Bun.file>) {
  const until = performance.now() + 3000;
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

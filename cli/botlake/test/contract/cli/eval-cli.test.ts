import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureEnv } from "../../fixtures/home.ts";

test("lake eval reports the failed process-group stop as a JSON CLI error", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "eval-wait-")));
  try {
    const runtime = join(home, ".botlake/node_modules/@botlake/core/src/runtime");
    await mkdir(runtime, { recursive: true });
    await Bun.write(join(runtime, "eval.ts"), "");
    let request = "";
    await using server = createServer((socket) => {
      const close = () => {
        socket.destroy();
      };
      socket.setTimeout(3_000, close);
      socket.on("error", close);
      socket.on("data", (chunk: Buffer) => {
        request += chunk.toString();
        if (!request.endsWith("\n")) return;
        socket.end(
          `${JSON.stringify({ ok: true, result: { path: home, name: "probe", coreVersion: "test", lakeWireVersion: 1 } })}\n`,
        );
      });
    });
    server.listen(join(home, "botlake.sock"));
    await once(server, "listening");

    const main = new URL("../../../src/entrypoints/main.ts", import.meta.url).href;
    const native = new URL("../../../src/adapters/native.ts", import.meta.url).href;
    // Replace only the addon in this child. The CLI, Jobs adapter, cancellation and reporter are real.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { mock } from "bun:test";
const wait = Promise.withResolvers();
mock.module(${JSON.stringify(native)}, () => ({
  loadNative: () => ({
    timeoutMs: () => 30_000,
    newJobCancel: () => ({
      started: true,
      cancel: () => wait.reject(new Error("owned job reap failed")),
    }),
    runOwnedJob: () => {
      process.emit("SIGINT");
      return wait.promise;
    },
  }),
}));
process.argv = [process.execPath, ${JSON.stringify(main)}, "lake", "eval", "--workspace", "probe", "return null;"];
await import(${JSON.stringify(main)});`,
      ],
      {
        cwd: home,
        env: fixtureEnv(home, { TMPDIR: home, BL_ERROR_FORMAT: "plain" }),
        signal: AbortSignal.timeout(3_000),
        killSignal: "SIGKILL",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(JSON.parse(stderr)).toEqual({
      code: "cli",
      details: null,
      type: "local",
      message:
        "eval interrupted, but stopping its process group failed: owned job reap failed; completed operations are not rolled back",
    });
    expect(JSON.parse(request)).toMatchObject({ operation: "lake-resolve", workspace: "probe" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

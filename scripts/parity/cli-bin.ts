import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import type { commands } from "./cli-process.ts";
import type { Host, Trace } from "./trace.ts";

const binRequest = z.object({
  protocol_version: z.literal(1),
  request_id: z.string().min(1),
  operation: z.literal("invoke"),
  workspace: z.literal("parity-bin"),
  payload: z.strictObject({
    name: z.literal("bins"),
    input: z.strictObject({ command: z.literal("plan"), name: z.string() }),
  }),
});

export async function captureBinEdges(host: Host, trace: Trace, run: ReturnType<typeof commands>) {
  const home = join(host.dir, "bin-oracle");
  await mkdir(home);

  // Answer below the typed lake registry so both admins receive exactly the same plan members.
  async function runPlan(name: string, plan: object) {
    let request = "";
    await using server = createServer((socket) => {
      // A failed CLI must not leave an idle connection holding the scripted server open.
      const close = () => {
        socket.destroy();
      };
      socket.setTimeout(5_000, close);
      socket.on("error", close);
      socket.on("data", (chunk: Buffer) => {
        request += chunk.toString();
        if (request.endsWith("\n")) socket.end(`${JSON.stringify({ ok: true, result: plan })}\n`);
      });
    });
    server.listen(join(home, "botlake.sock"));
    await once(server, "listening");
    const result = await run(["bin", "run", "--workspace", "parity-bin", name], {
      cwd: home,
      env: { BL_HOME: home },
    });
    assert.equal(binRequest.parse(JSON.parse(request)).payload.input.name, name);
    return result;
  }

  const canary = join(home, "plan-canary");
  const marker = Bun.file(join(home, "plan-executed"));
  await writeFile(canary, "#!/bin/sh\nprintf 'plan executed\\n' > plan-executed\n", {
    mode: 0o755,
  });
  const planCase = await runPlan("plan-case", {
    Operation: "bins plan",
    bin: "plan-case",
    runnable: true,
    exec: { path: canary, env: {} },
  });
  if (planCase.exitCode === 0) {
    assert.equal(await marker.text(), "plan executed\n");
  } else {
    assert.equal(await marker.exists(), false, "A rejected plan must not run the canary");
    assert.equal(
      planCase.stderr,
      '{"code":"cli","details":null,"message":"malformed bin plan","type":"local"}\n',
    );
  }
  trace.add("bin-plan-member-case", planCase);

  // exec /usr/bin/env directly: the shell and a JS process.env object can each reorder or drop
  // these variables. Compare the selected environ entries in the order the program received them.
  const env = {
    "!PARITY_BIN_A": "alpha",
    "02": "leading-zero",
    "10": "ten",
    "2": "two",
    PARITY_BIN_Z: "omega",
  };
  const { stdout, ...result } = await runPlan("numeric-env", {
    operation: "bins plan",
    bin: "numeric-env",
    runnable: true,
    exec: { path: "/usr/bin/env", env },
  });
  const selected = stdout
    .split("\n")
    .filter((line) => Object.hasOwn(env, line.split("=", 1)[0] ?? ""));
  assert.deepEqual(
    selected.toSorted(),
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .toSorted(),
  );
  trace.add("bin-run-numeric-env", { ...result, environOrder: selected.join("\n") });
}

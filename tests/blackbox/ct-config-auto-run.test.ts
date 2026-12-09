import { expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { system } from "./fixtures/system.ts";

test("packed ct-config admits opted-in Work only when its configured Auto Bot is selected", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("ct-auto-run", []);
    const lakeModule = join(workspace, ".botlake/lake.ts");
    const config = `import { createLake } from "@botlake/core";
import batteries from "@botlake/extension-batteries";
import identity from "@botlake/extension-identity";
import * as preset from "@botlake/extension-ct-config";
export const lake = createLake({
  name: "ct-auto-run",
  extensions: [batteries, identity, preset.flags, preset.references, preset.agents, preset.work],
});`;
    const codex = join(dirname(host.blBin), "co");
    await Bun.write(
      codex,
      `#!/usr/bin/env bun
await Bun.stdin.text();
console.log(JSON.stringify({ type: "thread.started", thread_id: "ct-auto-fixture-" + process.pid }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fixture" } }));
`,
    );
    await chmod(codex, 0o755);
    await Bun.write(lakeModule, config);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const { id } = z.object({ id: z.string() }).parse(
      await host.bl(workspace, "work", {
        command: "create",
        purpose: "implementation",
        title: "Preset admission",
      }),
    );
    await host.bl(workspace, "node", {
      command: "update",
      id,
      attributes: { "work-auto-bot/auto-run": true, "work-auto-bot/seat": "codex" },
    });
    expect(await host.bl(workspace, "gate", { command: "probes" })).toMatchObject({
      items: [{ name: "delay" }],
    });
    const gate = z.object({ id: z.string() }).parse(
      await host.bl(workspace, "gate", {
        command: "create",
        title: "Delay admission",
        probe: "delay",
        param: ["duration=1s"],
        dependent: [id],
      }),
    );
    expect(
      await host.bl(workspace, "await", {
        query: "node-closed",
        params: { id: gate.id },
        minCount: 1,
        timeoutSecs: 10,
      }),
    ).toMatchObject({ reason: "satisfied" });
    expect(await host.bl(workspace, "agent", { command: "list" })).toMatchObject({ total: 0 });

    await Bun.write(lakeModule, config.replace("preset.work]", "preset.work, preset.workAutoBot]"));
    await host.botlake(["lake", "restart", "--workspace", workspace]);
    expect(
      await host.bl(workspace, "await", {
        query: "agent-run-stopped",
        minCount: 1,
        timeoutSecs: 10,
      }),
    ).toMatchObject({ reason: "satisfied" });
    await host.bl(workspace, "work", { command: "close", id });
    const list = z
      .object({ runs: z.array(z.object({ id: z.string() })) })
      .parse(await host.bl(workspace, "agent", { command: "list", state: "stopped" }));
    const runs = await Promise.all(
      list.runs.map((run) => host.bl(workspace, "node", { command: "show", id: run.id })),
    );
    const run = z.object({ attributes: z.record(z.string(), z.json()) });
    expect(runs.map((entry) => run.parse(entry).attributes["agent/request-id"])).toContain(
      `work-auto-bot/${id}`,
    );
  } finally {
    await host.close();
  }
}, 60_000);

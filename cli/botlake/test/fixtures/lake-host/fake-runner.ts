import assert from "node:assert/strict";
import { closeSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const launch: unknown = JSON.parse(process.env["BOTLAKE_LAUNCH"] ?? "");
assert.ok(typeof launch === "object" && launch !== null);
assert.ok("generation" in launch && typeof launch.generation === "string");
assert.ok("socket" in launch && typeof launch.socket === "string");
const { generation, socket } = launch;
const mode = process.env["LAKE_HOST_CONTRACT_MODE"];

function reply(kind: string, body: object = {}): void {
  writeSync(3, `${JSON.stringify({ v: 1, kind, generation, ...body })}\n`);
}

function hang(): void {
  // A failing contract must not leave a permanently running child.
  setTimeout(() => process.exit(95), 15_000);
}

const activate = { v: 1, kind: "activate", generation };
const drain = { v: 1, kind: "drain", generation, reason: "restart", finish_ms: 17 };
if (mode === "scope-close") {
  writeSync(2, "prepared scope witness\n");
  hang();
}
let controls = 0;
reply("prepared", { wire_version: 1, name: "fake", core_version: "0.0.0" });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const control: unknown = JSON.parse(line);
  if (controls++ === 0) {
    assert.deepEqual(control, activate);
    if (mode === "crash") {
      Bun.serve({ unix: socket, fetch: () => new Response("crash fixture") });
      writeSync(1, "stdout before crash\n");
      writeSync(2, "stderr before crash\n");
      process.exit(73);
    }
    if (mode === "failed") {
      reply("failed", {
        phase: "activate",
        error: { code: "fixture", message: "fixture failure" },
      });
      hang();
      break;
    }
    if (mode === "eof") {
      closeSync(3);
      hang();
      break;
    }
    if (mode === "line-cap") {
      hang();
      // No newline or EOF: the live line must be rejected at the byte limit, not at parse time.
      const output = Bun.file(3).writer();
      await output.write(" ".repeat(1024 * 1024 + 1));
      await output.flush();
      break;
    }
    if (mode === "burst") {
      hang();
      const output = Bun.file(3).writer();
      const padding = "x".repeat(2048);
      writeFileSync("burst-started", "");
      for (let index = 0; index < 10_000; ++index) {
        const frame = `${JSON.stringify({ v: 1, kind: "ready", generation, info: { index, padding } })}\n`;
        assert.equal(await output.write(frame), frame.length);
        await output.flush();
      }
      writeFileSync("burst-finished", "");
      closeSync(3);
      process.exit(0);
    }
    assert.ok(mode === "stopped" || mode === "failed-drain-exit");
    reply("ready", { info: {} });
  } else {
    assert.equal(controls, 2);
    assert.deepEqual(control, drain);
  }
}

if (mode === "failed-drain-exit") {
  assert.equal(controls, 2);
  writeSync(2, "drain failure witness\n");
  reply("failed", { phase: "drain", error: { message: "fixture drain failure" } });
  process.exit(0);
}

if (mode === "stopped") {
  // This frame proves the adapter delivered the complete drain line and then closed stdin.
  assert.equal(controls, 2);
  reply("stopped");
  hang();
}

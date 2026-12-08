import { expect, test } from "bun:test";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";

import { standaloneLakeHostLayer } from "../src/adapters/standalone-lake-host.ts";
import { supervisorEnvLayer } from "../src/adapters/supervisor-env.ts";
import { supervisorIdsLayer } from "../src/adapters/supervisor-runtime.ts";
import { Lease } from "../src/ports/lease.ts";
import { makeHarness, run } from "./supervisor-harness.ts";

// Exercise both sides of the port. The fake runner records its actual inherited environment,
// independently of the caller's captured lake env, at each generation.
test("env add and remove change subsequent runner spawns but not the caller's lake env", async () => {
  const root = mkdtempSync(join(tmpdir(), "lake-env-"));
  try {
    const home = join(root, "home");
    const workspace = join(root, "ws");
    const cwd = join(workspace, ".botlake");
    const runner = join(cwd, "node_modules/@botlake/core/src/runtime");
    mkdirSync(runner, { recursive: true });
    writeFileSync(
      join(runner, "runner.ts"),
      `
      import { appendFileSync, writeSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const launch = JSON.parse(process.env.BOTLAKE_LAUNCH);
      appendFileSync('observed', JSON.stringify({ value:process.env.PROBE_VAR, launch })+'\\n');
      const reply=(kind,other={})=>writeSync(3,JSON.stringify({v:1,generation:launch.generation,kind,...other})+'\\n');
      reply('prepared',{wire_version:1, name:'env-test',core_version:'1'});
      for await (const line of createInterface({input:process.stdin})) {
        if (JSON.parse(line).kind==='activate') reply('ready',{info:{name:'env-test',coreVersion:'1',path:launch.workspace}});
        else {reply('stopped'); break;}
      }
    `,
    );
    const env = supervisorEnvLayer({ PATH: process.env["PATH"], PROBE_VAR: "initial" });
    const lease = Layer.succeed(Lease, {
      tryAcquire: (path) =>
        Effect.acquireRelease(
          Effect.sync(() => openSync(path, "a+", 0o600)),
          (fd) =>
            Effect.sync(() => {
              closeSync(fd);
            }),
        ),
    });
    const host = standaloneLakeHostLayer(home).pipe(
      Layer.provide(Layer.mergeAll(lease, env, supervisorIdsLayer)),
    );
    await run(() =>
      Effect.gen(function* () {
        const h = yield* makeHarness(Layer.merge(env, host));
        const start = () =>
          h.call({ operation: "lake-start", workspace, payload: { env: { PROBE_VAR: "caller" } } })
            .finished;
        const stop = () => h.call({ operation: "lake-stop", workspace, payload: {} }).finished;
        expect((yield* start())[0]).toMatchObject({ ok: true });
        const change = (operation: string, payload: object) =>
          h.call({ operation, payload }).finished;
        expect(yield* change("env-add", { name: "PROBE_VAR", value: "" })).toEqual([
          { ok: true, result: { name: "PROBE_VAR", action: "add" } },
        ]);
        expect((yield* stop())[0]).toMatchObject({ ok: true });
        expect((yield* start())[0]).toMatchObject({ ok: true });
        expect(yield* change("env-remove", { name: "PROBE_VAR" })).toEqual([
          { ok: true, result: { name: "PROBE_VAR", action: "remove" } },
        ]);
        expect((yield* stop())[0]).toMatchObject({ ok: true });
        expect((yield* start())[0]).toMatchObject({ ok: true });
        expect((yield* stop())[0]).toMatchObject({ ok: true });
        // The runner is looked up in the supervisor's current PATH; a miss reads as Go's does.
        yield* change("env-add", { name: "PATH", value: join(root, "no-bun-here") });
        expect((yield* start())[0]).toMatchObject({
          ok: false,
          error: { message: 'exec: "bun": executable file not found in $PATH' },
        });
      }),
    );
    const entries = readFileSync(join(cwd, "observed"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ value: "initial" });
    expect(entries[1]).toMatchObject({ value: "" });
    expect(entries[2]).not.toHaveProperty("value");
    for (const entry of entries)
      expect(entry).toMatchObject({ launch: { env: { PROBE_VAR: "caller" } } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

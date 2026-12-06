import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";

import { standaloneLakeHost } from "../src/adapters/standalone-lake-host.ts";
import { supervisorEnv } from "../src/adapters/supervisor-env.ts";
import type { LeasePort } from "../src/ports/lease.ts";

function fixture(temp: string, script: string) {
  const workspace = join(temp, "ws");
  const cwd = join(workspace, ".botlake");
  const runtime = join(cwd, "node_modules/@botlake/core/src/runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, "runner.ts"), script);
  return { workspace, marker: join(cwd, "pid"), home: join(temp, "home") };
}

test("a failure closing the parent's descriptors rolls back even an already-running member", async () => {
  const temp = mkdtempSync(join(tmpdir(), "lh-rollback-"));
  try {
    const { workspace, marker, home } = fixture(
      temp,
      `await Bun.write("pid", String(process.pid)); await Bun.sleep(10_000);`,
    );
    const lease: LeasePort = {
      tryAcquire: (path) =>
        Effect.acquireRelease(
          Effect.sync(() => openSync(path, "a+", 0o600)),
          (fd) =>
            Effect.promise(async () => {
              closeSync(fd);
              const until = performance.now() + 3000;
              while (!existsSync(marker)) {
                if (performance.now() >= until) throw new Error("fixture failed to start");
                await Bun.sleep(5);
              }
              throw new Error("injected release failure");
            }),
        ),
    };
    const host = standaloneLakeHost({ home, childEnv: supervisorEnv(process.env).snapshot, lease });
    await assert.rejects(
      Effect.runPromise(Effect.scoped(host.start(workspace, {}))),
      /injected release failure/u,
    );
    const pid = Number(readFileSync(marker, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a post-reap probe close failure preserves exit and crash-log evidence", async () => {
  const temp = mkdtempSync(join(tmpdir(), "lh-probe-"));
  try {
    const { workspace, home } = fixture(temp, `console.log("crash witness"); process.exit(17);`);
    let closes = 0;
    const lease: LeasePort = {
      tryAcquire: (path) =>
        Effect.acquireRelease(
          Effect.sync(() => openSync(path, "a+", 0o600)),
          (fd) =>
            Effect.sync(() => {
              closeSync(fd);
              if (++closes === 2) throw new Error("probe close failed");
            }),
        ),
    };
    const host = standaloneLakeHost({ home, childEnv: supervisorEnv(process.env).snapshot, lease });
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const member = yield* host.start(workspace, {});
          return yield* member.exited;
        }),
      ),
    );
    expect(exit.code).toBe(17);
    expect(exit.lease).toBe("unknown");
    expect(exit.leaseError).toContain("probe close failed");
    assert.ok(exit.logPath !== null);
    expect(readFileSync(exit.logPath, "utf8")).toContain("crash witness");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

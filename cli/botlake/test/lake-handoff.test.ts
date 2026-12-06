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
import type { LeasePort } from "../src/ports/lease.ts";

test("a failure closing the parent's descriptors rolls back even an already-running member", async () => {
  const temp = mkdtempSync(join(tmpdir(), "lh-rollback-"));
  try {
    const workspace = join(temp, "ws");
    const cwd = join(workspace, ".botlake");
    const runtime = join(cwd, "node_modules/@botlake/core/src/runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(
      join(runtime, "runner.ts"),
      `await Bun.write("pid", String(process.pid)); await Bun.sleep(10_000);`,
    );
    const marker = join(cwd, "pid");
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
    const host = standaloneLakeHost({ home: join(temp, "home"), lease });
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

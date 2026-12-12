// Compile with the same flags and staged .node as the CLI. Does not start a supervisor.
import assert from "node:assert/strict";
import { closeSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadNative } from "../src/adapters/native.ts";

const before = performance.now();
const native = loadNative();
const loadMs = performance.now() - before;
const [mode, dir] = process.argv.slice(2);
if (mode === "account-home") {
  process.stdout.write(native.accountHome());
  process.exit(0);
}
if (dir === undefined) throw new Error("expected probe mode and scratch directory");
const repo = join(realpathSync(dir), "repo with λ");
const common = join(repo, ".git");
mkdirSync(common, { recursive: true });
writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
assert.equal(native.defaultWorkspace(join(dir, "missing"), "explicit"), "explicit");
assert.equal(native.defaultWorkspace(repo, ""), repo);
assert.deepEqual(native.resolveContext(repo, "", "", ""), {
  cwd: repo,
  workspace: repo,
  worktree: repo,
  common,
});
assert.equal(native.timeoutMs("+1m0.125s"), 60125);
assert.throws(() => native.timeoutMs("999µs"), /at least 1ms/u);
const path = join(dir, "probe.lock");
const lock = await native.tryLock(path);
assert.ok(lock !== null);
assert.equal(await native.tryLock(path), null);
closeSync(lock);
const next = await native.tryLock(path);
assert.ok(next !== null);
closeSync(next);
await assert.rejects(native.tryLock(join(path, "missing")), /lock .*missing/u);
if (mode === "panic") {
  assert.ok(hasPanicProbe(native));
  assert.throws(() => {
    native.panicProbe();
  }, /botlake-node deliberate panic/u);
  // The process survived and the addon is still callable.
  assert.equal(native.timeoutMs("1s"), 1000);
} else {
  assert.equal(mode, "release");
  assert.ok(!("panicProbe" in native));
}
console.log(loadMs);

function hasPanicProbe(value: object): value is { panicProbe(): void } {
  return "panicProbe" in value && typeof value.panicProbe === "function";
}

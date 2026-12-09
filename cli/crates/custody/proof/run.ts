// One command for Darwin and Linux (including a non-root --init container), from the repo root:
//   bun cli/crates/custody/proof/run.ts
// Builds the node addon with the `custody-probe` feature into an isolated target directory, then
// runs probe.ts under the pinned Bun interpreted and as a `bun build --compile` executable. Needs
// only bun and cargo; it starts no supervisor. Heavy: run it under the CPU lock.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildRust, compileNativeBun } from "../../../../scripts/build-cli.ts";

const root = resolve(import.meta.dirname, "../../../..");
const proof = import.meta.dirname;

const pinned = /^bun = "([^"]+)"/mu.exec(await readFile(join(root, "mise.toml"), "utf8"))?.[1];
const onPath = (await capture(["bun", "--version"])).trim();
if (Bun.version !== pinned || onPath !== pinned)
  throw new Error(
    `proof needs the pinned Bun ${pinned}; running ${Bun.version}, PATH has ${onPath}`,
  );

const scratch = await mkdtemp(join(tmpdir(), "botlake-custody-proof-"));
try {
  // Reused between runs so a repeat only relinks; never shared with the production target tree.
  const target =
    process.env["BOTLAKE_PROOF_TARGET"] ?? join(tmpdir(), "botlake-custody-proof-target");
  const { addon } = await buildRust([
    "--release",
    "--target-dir",
    target,
    "--features",
    "botlake-node/custody-probe",
  ]);

  const stage = join(scratch, "stage");
  const home = join(scratch, "home");
  await mkdir(stage);
  await mkdir(join(home, "tmp"), { recursive: true });
  await copyFile(addon, join(stage, "botlake-native.node"));
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: join(home, "tmp"),
  };

  await verify("interpreted", ["bun", join(proof, "probe.ts")], {
    ...env,
    NODE_PATH: stage,
  });
  const compiled = join(scratch, "probe");
  await compileNativeBun(join(proof, "probe.ts"), compiled, addon);
  await verify("compiled", [compiled], env);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

/** Require positive evidence that the intended entrypoint ran, not merely exit zero. */
async function verify(mode: string, argv: string[], env: Record<string, string>): Promise<void> {
  const child = Bun.spawn([...argv, mode], {
    cwd: "/",
    env,
    stdout: "pipe",
    stderr: "inherit",
    timeout: 180_000,
  });
  const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed (exit ${code})`);
  console.log(out.trimEnd());
  const report: unknown = JSON.parse(out);
  assert.deepEqual(report, {
    mode,
    bun: pinned,
    revision: Bun.revision,
    platform: `${process.platform}-${process.arch}`,
    spawns: 48,
    reaped: 48,
    runtimeChildrenChecked: 592,
    syncChildrenChecked: 24,
    abandonedWorkers: 6,
    exact: { exited: 24, signalled: 24 },
  });
}

async function capture(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "inherit" });
  const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`${argv.join(" ")} failed (exit ${code})`);
  return out;
}

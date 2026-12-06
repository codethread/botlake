import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildRust, compileNativeBun } from "../../scripts/build-cli.ts";

test("compiled Bun bridge contains the selected native build and translates Rust panics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-native-"));
  try {
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    await mkdir(home);
    await mkdir(tmp);
    // A feature-enabled cdylib has the same filename as production's. Isolate Cargo outputs too.
    for (const mode of ["release", "panic"] as const) {
      const flags = ["--release", "--target-dir", join(dir, "target")];
      if (mode === "panic") flags.push("--features", "botlake-node/panic-probe");
      const { addon } = await buildRust(flags);
      const bin = join(dir, mode);
      await compileNativeBun("test/native-probe.ts", bin, addon);
      const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp };
      const result = spawnSync(bin, [mode, home], { cwd: "/", env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(Number(result.stdout.trim())).toBeGreaterThan(0);
      if (mode === "release" && process.platform === "darwin" && process.getuid?.() !== 0) {
        // Bun on macOS extracts the embedded .node; Linux can load it from a memfd instead.
        const readOnly = join(dir, "read-only");
        await mkdir(readOnly, { mode: 0o500 });
        const failed = spawnSync(bin, [mode, home], {
          cwd: "/",
          env: { ...env, TMPDIR: readOnly },
          encoding: "utf8",
        });
        await chmod(readOnly, 0o700);
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain("cannot load botlake-native.node");
        expect(failed.stderr).toContain("temporary directory is writable");
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 300000);

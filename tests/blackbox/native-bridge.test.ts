import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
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
      if (mode === "release") {
        const account = (accountEnv: Record<string, string>) => {
          const output = spawnSync(bin, ["account-home"], {
            cwd: "/",
            env: accountEnv,
            encoding: "utf8",
          });
          expect(output.status, output.stderr).toBe(0);
          return output.stdout;
        };
        const withHome = account(env);
        expect(withHome).toMatch(/^\//u);
        expect(withHome).not.toBe(home);
        expect(withHome).toBe(account({ PATH: env.PATH, TMPDIR: tmp }));
        // The loader, not Bun, extracted it: one private copy and no scratch file.
        const own = `botlake-${process.geteuid?.()}`;
        expect(await readdir(tmp)).toEqual([own]);
        const copies = await readdir(join(tmp, own));
        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatch(/^botlake-native-[0-9a-f]+\.node$/u);
      }
      if (mode === "release" && process.getuid?.() !== 0) {
        // A read-only TMPDIR leaves the loader nowhere to extract the addon.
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

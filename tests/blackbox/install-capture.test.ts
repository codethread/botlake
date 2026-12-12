import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { buildRust, compileNativeBun } from "../../scripts/build-cli.ts";

const fixture = fileURLToPath(
  new URL("../../cli/botlake/test/fixtures/install-capture.sh", import.meta.url),
);

test("compiled install adapter drains one bounded pipe without leaking inherited writers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-install-capture-"));
  try {
    const home = join(dir, "home");
    const blHome = join(dir, "bl-home");
    await Promise.all(
      [home, blHome, join(dir, "bin"), join(dir, ".botlake")].map((path) => mkdir(path)),
    );
    const fakeBun = join(dir, "bin", "bun");
    await copyFile(fixture, fakeBun);
    await chmod(fakeBun, 0o700);
    const addon =
      process.env["BOTLAKE_TEST_RELEASE_ADDON"] ?? (await buildRust(["--release"])).addon;
    const bin = join(dir, "probe");
    await compileNativeBun("test/install-capture-probe.ts", bin, addon);
    const result = spawnSync(bin, [dir], {
      cwd: dir,
      env: fixtureEnv(blHome, { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: dir }),
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.status, result.stderr === "" ? String(result.error) : result.stderr).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 300_000);

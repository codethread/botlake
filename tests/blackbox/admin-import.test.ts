import { expect, test } from "bun:test";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { buildRust } from "../../scripts/build-cli.ts";
import { source, system } from "./fixtures/system.ts";

const trap = "supervisor-only module evaluated by compiled entrypoint";

// This tests the actual entrypoint and Bun's compiled module initialization, not source
// text, startup timing or a production probe flag. `start` is the positive control.
test("compiled admin commands leave the supervisor graph unevaluated", async () => {
  const host = await system({ supervisor: "go", admin: "go" });
  try {
    const { addon } = await buildRust(["--quiet"]);
    const stagedAddon = join(host.dir, "botlake-native.node");
    await copyFile(addon, stagedAddon);
    const probe = join(host.dir, "botlake-probe");
    const version = await run(host.supervisorBin, ["--version"]);
    expect(version.code).toBe(0);
    const { cli_build_id: buildId } = z
      .object({ cli_build_id: z.string().min(1) })
      .parse(JSON.parse(version.stdout));
    await Bun.build({
      entrypoints: [join(source, "cli/botlake/src/entrypoints/main.ts")],
      compile: { outfile: probe, autoloadDotenv: false, autoloadBunfig: false },
      bytecode: true,
      format: "esm",
      define: { BOTLAKE_BUILD_ID: JSON.stringify(buildId) },
      plugins: [
        {
          name: "trap-supervisor-imports",
          setup(build) {
            build.onResolve({ filter: /^botlake-native\.node$/u }, () => ({ path: stagedAddon }));
            build.onLoad(
              {
                filter:
                  /\/(?:src\/(?:entrypoints\/start\.ts|application\/.*\.ts|adapters\/stderr-logging\.ts)|node_modules\/xstate\/.*\.[cm]?js)$/u,
              },
              async ({ path, loader }) => ({
                contents: `throw new Error(${JSON.stringify(trap)});\n${await Bun.file(path).text()}`,
                loader,
              }),
            );
          },
        },
      ],
    });

    const offline = join(host.dir, "offline");
    const help = await run(probe, ["start", "--help"], offline);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toContain("botlake start");
    expect(help.stdout).toContain("Run the supervisor in the foreground");
    expect(await run(probe, ["--version"], offline)).toEqual(version);
    const workspace = await host.workspace("import-probe", []);
    await Bun.write(join(workspace, ".git/HEAD"), "ref: refs/heads/main\n");
    await host.botlake(["lake", "start", "--workspace", workspace]);
    // Exercise both ordinary socket I/O and the native addon path for Git discovery.
    for (const args of [["status"], ["lake", "status"]]) {
      const expected = await run(host.supervisorBin, args, host.home, workspace);
      expect(expected).toMatchObject({ code: 0, stderr: "" });
      expect(await run(probe, args, host.home, workspace)).toEqual(expected);
    }

    const control = await run(probe, ["start"], offline);
    expect(control.code).not.toBe(0);
    expect(control.stderr).toContain(trap);

    async function run(binary: string, args: string[], home = host.home, cwd = host.dir) {
      const child = Bun.spawn([binary, ...args], {
        cwd,
        env: { BL_HOME: home, HOME: host.dir, TMPDIR: host.dir, PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(10_000),
        killSignal: "SIGKILL",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    }
  } finally {
    await host.close();
  }
}, 300_000);

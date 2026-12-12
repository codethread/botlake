import { expect, test } from "bun:test";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { assertFixtureHome, fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { buildRust } from "../../scripts/build-cli.ts";
import { source, system } from "./fixtures/system.ts";

const trap = "supervisor-only module evaluated by compiled entrypoint";
const exporter = "trace exporter evaluated by compiled entrypoint";
const exporterModule = /\/(?:trace-export\.ts|OtlpTracer\.[cm]?[jt]s)$/u;
const trapSupervisor = { BL_TRAP_SUPERVISOR: "1" };
const dummyEndpoint = "http://127.0.0.1:1/v1/traces";

// This tests the actual entrypoint and Bun's compiled module initialization, not source
// text, startup timing or a production probe flag. `start` is the positive control.
test("compiled admin commands leave the supervisor graph unevaluated", async () => {
  const host = await system();
  try {
    const addon = process.env["BOTLAKE_TEST_DEV_ADDON"] ?? (await buildRust(["--quiet"])).addon;
    const stagedAddon = join(host.dir, "botlake-native.node");
    await copyFile(addon, stagedAddon);
    const probe = join(host.dir, "botlake-probe");
    const version = await run(host.botlakeBin, ["--version"]);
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
                  /\/(?:src\/(?:entrypoints\/start\.ts|application\/.*\.ts|adapters\/(?:stderr-logging|trace-export)\.ts)|node_modules\/xstate\/.*\.[cm]?js|.*\/OtlpTracer\.[cm]?[jt]s)$/u,
              },
              async ({ path, loader }) => ({
                contents: `${
                  exporterModule.test(path)
                    ? `throw new Error(${JSON.stringify(exporter)});`
                    : `if (process.env.BL_TRAP_SUPERVISOR === "1") throw new Error(${JSON.stringify(trap)});`
                }\n${await Bun.file(path).text()}`,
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
      const expected = await run(host.botlakeBin, args, host.home, workspace);
      expect(expected).toMatchObject({ code: 0, stderr: "" });
      expect(await run(probe, args, host.home, workspace)).toEqual(expected);
    }

    const control = await run(probe, ["start"], offline);
    expect(control.code).not.toBe(0);
    expect(control.stderr).toContain(trap);

    // The only module that tests the flag is start. An enabled setting is harmless for
    // admin commands (even those which reach the running daemon or dynamic client handlers).
    const exportOn = { BL_TRAP_SUPERVISOR: undefined, BL_OTLP_ENDPOINT: dummyEndpoint };
    for (const args of [
      ["--version"],
      ["status"],
      ["inspect"],
      ["lake", "eval", "return 1"],
      ["bin", "list"],
      ["init", "--help"],
    ]) {
      const result = await run(probe, args, offline, host.dir, exportOn);
      expect(result.stderr).not.toContain(exporter);
      expect(result.stderr).not.toContain(trap);
    }
    const completion = await run(probe, ["--completions", "zsh"], offline, host.dir, exportOn);
    expect(completion).toMatchObject({ code: 0, stderr: "" });
    expect(completion.stdout).toContain("compdef _botlake botlake");

    const offEnv = { BL_TRAP_SUPERVISOR: undefined };
    const daemon = Bun.spawn([probe, "start"], {
      cwd: host.dir,
      env: probeEnv(offline, offEnv),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const ready = daemon.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const diagnostics = new Response(daemon.stderr).text();
    try {
      expect((await ready.read()).value).toBe('{"ready":true}\n');
      const status = await run(probe, ["status"], offline, host.dir, offEnv);
      expect(status.code).toBe(0);
      assertFixtureHome(JSON.parse(status.stdout), offline, daemon.pid);
      expect((await run(probe, ["stop"], offline, host.dir, offEnv)).code).toBe(0);
      expect(await daemon.exited).toBe(0);
      expect(await diagnostics).not.toContain(exporter);
    } finally {
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
      await daemon.exited;
      ready.releaseLock();
    }
    const enabled = await run(probe, ["start"], offline, host.dir, exportOn);
    expect(enabled.code).toBe(1);
    expect(enabled.stderr).toContain(exporter);

    function probeEnv(home: string, overrides: Record<string, string | undefined>) {
      return fixtureEnv(home, {
        HOME: host.dir,
        TMPDIR: host.dir,
        PATH: "/usr/bin:/bin",
        ...overrides,
      });
    }

    async function run(
      binary: string,
      args: string[],
      home = host.home,
      cwd = host.dir,
      overrides: Record<string, string | undefined> = trapSupervisor,
    ) {
      const child = Bun.spawn([binary, ...args], {
        cwd,
        env: probeEnv(home, overrides),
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

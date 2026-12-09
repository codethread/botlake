import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bunCompileFlags } from "../../scripts/build-cli.ts";
import { builtCli } from "./fixtures/executables.ts";

async function run(argv: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, {
    cwd,
    env: { ...process.env, BOTLAKE_PROBE: undefined },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${stderr}`);
  return { stdout, stderr };
}

test("compiled Bun executables ignore .env and bunfig.toml in the working directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botlake-autoload-"));
  try {
    const cwd = join(dir, "workspace");
    const marker = join(dir, "preloaded");
    await Bun.write(join(cwd, ".env"), "BOTLAKE_PROBE=from-dotenv\n");
    await Bun.write(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    await Bun.write(
      join(cwd, "preload.ts"),
      `await Bun.write(${JSON.stringify(marker)}, "");\nprocess.env["BOTLAKE_PROBE"] ??= "from-bunfig";\n`,
    );

    const bin = await builtCli();
    expect((await readdir(bin)).toSorted()).toEqual(["bl", "botlake"]);
    const bl = await run([join(bin, "bl"), "--version"], cwd);
    const botlake = await run([join(bin, "botlake"), "--version"], cwd);
    const version = (await Bun.file(new URL("../../cli/VERSION", import.meta.url)).text()).trim();
    expect(bl.stderr).toBe("");
    expect(botlake.stderr).toBe("");
    const buildId: unknown = expect.stringMatching(/\S/u);
    expect(JSON.parse(bl.stdout)).toEqual({
      cli_version: version,
      cli_build_id: buildId,
      protocol_version: 1,
    });
    expect(JSON.parse(botlake.stdout)).toEqual(JSON.parse(bl.stdout));
    expect(await Bun.file(marker).exists()).toBe(false);

    // The shipped executable cannot print its environment, so a probe built the same way does.
    await Bun.write(
      join(dir, "probe.ts"),
      'process.stdout.write(process.env["BOTLAKE_PROBE"] ?? "clean");\n',
    );
    const probe = async (flags: string[]) => {
      const outfile = join(dir, `probe-${flags.length}`);
      await run(["bun", "build", ...flags, "--outfile", outfile, join(dir, "probe.ts")], dir);
      return (await run([outfile], cwd)).stdout;
    };
    expect(await probe(bunCompileFlags)).toBe("clean");
    expect(await Bun.file(marker).exists()).toBe(false);
    // Without the flags the same directory leaks, so the probe can see what the flags prevent.
    expect(await probe(bunCompileFlags.filter((flag) => !flag.includes("autoload")))).toBe(
      "from-dotenv",
    );
    expect(await Bun.file(marker).exists()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 300000);

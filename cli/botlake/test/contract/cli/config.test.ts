import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../../../src/entrypoints/main.ts", import.meta.url));

async function botlake(args: readonly string[], env: Readonly<Record<string, string>>) {
  const cwd = await mkdtemp(join(tmpdir(), "bl-config-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", main, ...args], {
      cwd,
      env: { ...env },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(3_000),
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    return { code, stdout, stderr, files: await readdir(cwd) };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a malformed BL_ERROR_FORMAT fails a command with the configuration error before it acts", async () => {
  for (const args of [["status"], ["start"], ["lake", "list"], ["init", "--workspace", "."]]) {
    expect(await botlake(args, { BL_HOME: "home", BL_ERROR_FORMAT: "yaml" })).toEqual({
      code: 1,
      stdout: "",
      stderr: 'error [cli]: Expected "" | "plain" | "pretty" | "json"\n  at ["BL_ERROR_FORMAT"]\n',
      files: [],
    });
  }
});

test.each([["status"], ["start"]])(
  "an empty BL_HOME and HOME fail %s with the configuration error",
  async (command) => {
    expect(await botlake([command], { BL_HOME: "", HOME: "" })).toMatchObject({
      code: 1,
      stdout: "",
      stderr: "error [cli]: $HOME is not defined\n",
    });
  },
);

test.each([{ args: ["bin", "list", "--workspace", "w"] }, { args: ["lake", "eval", "return 1"] }])(
  "$args keeps JSON errors for invalid BL_ERROR_FORMAT",
  async ({ args }) => {
    const result = await botlake(args, { BL_HOME: "home", BL_ERROR_FORMAT: "yaml" });
    expect(result).toMatchObject({ code: 1, stdout: "", files: [] });
    expect(JSON.parse(result.stderr)).toEqual({
      type: "local",
      code: "cli",
      message: 'Expected "" | "plain" | "pretty" | "json"\n  at ["BL_ERROR_FORMAT"]',
      details: null,
    });
  },
);

test("start warns about the audience and refuses the orphan watchdog before home lookup", async () => {
  const result = await botlake(["start"], {
    BL_AUDIENCE: "",
    BUN_FEATURE_FLAG_NO_ORPHANS: "",
    BL_HOME: "",
    HOME: "",
  });
  expect(result).toMatchObject({ code: 1, stdout: "" });
  expect(result.files).not.toContain("botlake.lock");
  const [first, second] = result.stderr.split("\n");
  expect(first).toStartWith("warning: BL_AUDIENCE is set at lake startup;");
  expect(second).toStartWith("error [cli]: BUN_FEATURE_FLAG_NO_ORPHANS is defined:");
});

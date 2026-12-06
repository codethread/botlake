import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import goCLI from "./vectors/cli/go.json";

const entry = fileURLToPath(new URL("../src/entrypoints/main.ts", import.meta.url));

async function temporary(fn: (root: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "botlake-init-"));
  try {
    await fn(await realpath(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runInit(root: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, "init", ...args], {
    cwd: root,
    env: { HOME: root, BL_HOME: join(root, "home"), PATH: "/usr/bin:/bin", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { exitCode, signalCode: child.signalCode, stdout, stderr };
}

async function filesAt(workspace: string): Promise<Record<string, string> | null> {
  const config = join(workspace, ".botlake");
  try {
    const entries = await readdir(config);
    return Object.fromEntries(
      await Promise.all(
        entries.map(async (file) => [file, await readFile(join(config, file), "utf8")] as const),
      ),
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

test("init matches Go's creation, repeat, preservation, guidance and installer transcripts", async () => {
  await temporary(async (root) => {
    const fakeBin = join(root, "bin");
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "bun"),
      `#!/bin/sh
printf 'install cwd=%s argv:' "$PWD"
printf ' <%s>' "$@"
printf '\\n'
printf 'install diagnostic\\n' >&2
exit "$PARITY_INSTALL_STATUS"
`,
      { mode: 0o755 },
    );

    async function check(
      name: string,
      folder: string,
      args: string[],
      env: Record<string, string> = {},
    ) {
      const workspace = join(root, folder);
      const expected = goCLI.find((item) => item.case === `init-${name}`)?.observation;
      if (expected?.files === undefined) throw new Error(`missing Go observation for init-${name}`);
      const output = await runInit(root, args, {
        PATH: `${fakeBin}:/usr/bin:/bin`,
        PARITY_INSTALL_STATUS: "0",
        ...env,
      });
      expect({
        ...output,
        stdout: output.stdout.replaceAll(root, "@parity:root"),
        stderr: output.stderr.replaceAll(root, "@parity:root"),
        files: await filesAt(workspace),
      }).toEqual({ ...expected, files: expected.files });
    }

    const fresh = join(root, "fresh-project");
    await mkdir(fresh);
    await writeFile(join(fresh, "bun.lock"), "root lock\n");
    await check("reject-invalid-name", "fresh-project", [
      "--workspace",
      fresh,
      "--name",
      "123-invalid",
    ]);
    await check("create-with-root-lock", "fresh-project", [
      "--workspace",
      fresh,
      "--name",
      "published",
    ]);
    await check("repeat", "fresh-project", [], { BL_WORKSPACE: fresh });
    await check("refuse-rename", "fresh-project", ["--workspace", fresh, "--name", "new-name"]);

    const existing = join(root, "existing-project");
    const config = join(existing, ".botlake");
    await mkdir(config, { recursive: true });
    await writeFile(join(existing, "bun.lock"), "root lock\n");
    await writeFile(join(existing, "bunfig.toml"), "# root install policy\n");
    await writeFile(join(config, "bunfig.toml"), "# local install policy\n");
    await writeFile(join(config, ".gitignore"), "keep.me\n/node_modules/");
    await writeFile(
      join(config, "package.json"),
      '{"name":"preserve-me","dependencies":{"@botlake/core":"1.2.3","other":"3.4.5"},"scripts":{"example":"preserve me"}}\n',
    );
    await check("preserve-existing-files-and-fields", "existing-project", [
      "--workspace",
      existing,
    ]);

    for (const [folder, status] of [
      ["install-success", "0"],
      ["install-failure", "9"],
    ] as const) {
      const workspace = join(root, folder);
      await mkdir(workspace);
      if (status === "9")
        await writeFile(join(workspace, "bunfig.toml"), "# root install policy\n");
      await check(folder, folder, ["--workspace", workspace], { PARITY_INSTALL_STATUS: status });
    }
  });
});

test("init follows workspace symlinks and preserves caller spelling like Go", async () => {
  await temporary(async (root) => {
    const diskName = "FiXTure";
    const actual = join(root, diskName);
    await mkdir(join(actual, "child"), { recursive: true });
    await writeFile(join(actual, "bun.lock"), "root lock\n");
    const name = (await Bun.file(join(root, "fixture", "bun.lock")).exists())
      ? "fixture"
      : diskName;
    const workspace = join(root, name);
    await mkdir(join(root, "nested"));
    await symlink(`../${name}/child`, join(root, "nested", "jump"));
    await symlink("nested/jump/..", join(root, "alias"));
    const missing = join(root, "missing");

    const init = await runInit(root, ["--workspace", "alias"], { BL_WORKSPACE: missing });
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toBe(`${JSON.stringify({ created: true, name, workspace })}\n`);
    expect(await filesAt(actual)).toHaveProperty(["lake.ts"]);

    const caller = join(root, "nested", "caller");
    const logicalCwd = join(root, "logical-caller");
    await mkdir(caller);
    await symlink(caller, logicalCwd);
    const repeat = await runInit(caller, ["--workspace", `../${name}`], { PWD: logicalCwd });
    expect(repeat.exitCode).toBe(0);
    expect(repeat.stdout).toBe(`${JSON.stringify({ created: false, name, workspace })}\n`);

    const absent = await runInit(root, ["--workspace", join(missing, "child")]);
    expect(absent.exitCode).toBe(1);
    expect(absent.stdout).toBe("");
    expect(absent.stderr).toBe(`error [cli]: lstat ${missing}: no such file or directory\n`);
    expect(await readdir(root)).not.toContain("missing");
  });
});

test("init preserves raw manifest values and honors explicit dependency pins and overrides", async () => {
  await temporary(async (root) => {
    const workspace = join(root, "project");
    const config = join(workspace, ".botlake");
    await mkdir(config, { recursive: true });
    await writeFile(join(workspace, "bun.lock"), "root lock\n");
    await writeFile(
      join(config, "package.json"),
      `{
      "metadata": {"z":1.00e+40,"a": [9007199254740993, "<&\\u003E", {}]},
      "overrides": {"@botlake/core":{"child":"local"},"z":1.0},
      "dependencies": {"@botlake/extension-batteries":"pinned","other":null}
    }`,
    );
    const result = await runInit(root, ["--workspace", workspace]);
    expect(result.exitCode).toBe(0);
    const manifest = await readFile(join(config, "package.json"), "utf8");
    expect(manifest).toContain('"@botlake/extension-batteries": "pinned",\n    "other": ""');
    expect(manifest).toContain(`"metadata": {
    "z": 1.00e+40,
    "a": [
      9007199254740993,
      "\\u003c\\u0026\\u003E",
      {}
    ]
  },`);
    expect(manifest).toContain(`"overrides": {
    "@botlake/core": {
      "child": "local"
    },
    "z": 1.0
  }`);
  });
});

test("init rejects invalid package shapes before writing workspace files", async () => {
  await temporary(async (root) => {
    const workspace = join(root, "project");
    const config = join(workspace, ".botlake");
    await mkdir(config, { recursive: true });
    await writeFile(join(workspace, "bun.lock"), "root lock\n");
    for (const [pkg, message] of [
      ["null", ".botlake/package.json must be an object"],
      ['{"dependencies":null}', "package dependencies must be an object"],
      [
        '{"dependencies":{"other":42}}',
        "json: cannot unmarshal number into Go value of type string",
      ],
      ['{"overrides":null}', "package overrides must be an object"],
    ] as const) {
      await writeFile(join(config, "package.json"), pkg);
      const error = await runInit(root, ["--workspace", workspace]);
      expect(error.exitCode).toBe(1);
      expect(error.stdout).toBe("");
      expect(error.stderr).toEndWith(`error [cli]: ${message}\n`);
      expect(await filesAt(workspace)).toEqual({ "package.json": pkg });
    }
  });
});

test("init distinguishes installer termination from the same explicit exit status", async () => {
  await temporary(async (root) => {
    const fakeBin = join(root, "bin");
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "bun"),
      `#!/bin/sh
if [ "$TERMINATE" = "1" ]; then kill -TERM "$$"; fi
exit 143
`,
      { mode: 0o755 },
    );
    for (const [flag, message] of [
      ["1", "signal: terminated"],
      ["0", "exit status 143"],
    ] as const) {
      const workspace = join(root, `project-${flag}`);
      await mkdir(workspace);
      const result = await runInit(root, ["--workspace", workspace], {
        PATH: fakeBin,
        TERMINATE: flag,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`failed: ${message}; fix the install error`);
      expect(await filesAt(workspace)).toHaveProperty(["lake.ts"]);
    }
  });
});

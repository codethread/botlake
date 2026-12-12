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

import { fixtureEnv } from "../../fixtures/home.ts";

const entry = fileURLToPath(new URL("../../../src/entrypoints/main.ts", import.meta.url));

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
    env: fixtureEnv(join(root, "home"), { HOME: root, PATH: "/usr/bin:/bin", ...env }),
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

test("init validates names, skips installation with a root lock and preserves existing configuration", async () => {
  await temporary(async (root) => {
    const workspace = join(root, "project");
    await mkdir(workspace);
    await writeFile(join(workspace, "bun.lock"), "root lock\n");
    const args = ["--workspace", workspace];
    const invalid = await runInit(root, [...args, "--name", "123-invalid"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("invalid workspace name");
    expect(await filesAt(workspace)).toBeNull();

    const config = join(workspace, ".botlake");
    await mkdir(config);
    await writeFile(join(workspace, "bunfig.toml"), "# root install policy\n");
    await writeFile(join(config, "bunfig.toml"), "# local install policy\n");
    await writeFile(join(config, ".gitignore"), "keep.me\n/node_modules/");
    await writeFile(
      join(config, "package.json"),
      '{"name":"preserve-me","dependencies":{"@botlake/core":"1.2.3","other":"3.4.5"},"scripts":{"example":"preserve me"}}\n',
    );
    const created = await runInit(root, [...args, "--name", "published"]);
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.stdout)).toEqual({ created: true, name: "published", workspace });
    expect(created.stderr).toContain("Root bun.lock and bunfig.toml found. Skipping installation");
    const files = await filesAt(workspace);
    expect(files?.["bunfig.toml"]).toBe("# local install policy\n");
    expect(files?.[".gitignore"]).toBe("keep.me\n/node_modules/\n/world.db*\n");
    expect(files?.["lake.ts"]).toContain(
      'createLake({ name: "published", extensions: [batteries()] })',
    );
    expect(await Bun.file(join(config, "package.json")).json()).toEqual({
      name: "preserve-me",
      dependencies: {
        "@botlake/core": "1.2.3",
        "@botlake/extension-batteries": "0.2.0",
        other: "3.4.5",
      },
      scripts: { example: "preserve me" },
    });

    const repeat = await runInit(root, [], { BL_WORKSPACE: workspace });
    expect(repeat.exitCode).toBe(0);
    expect(JSON.parse(repeat.stdout)).toEqual({ created: false, name: "project", workspace });
    const rename = await runInit(root, [...args, "--name", "new-name"]);
    expect(rename.exitCode).toBe(1);
    expect(rename.stderr).toContain("workspace already exists");
    expect(await filesAt(workspace)).toEqual(files);
  });
});

test("init runs a frozen install in the new configuration and exposes failure diagnostics", async () => {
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
exit "$INSTALL_STATUS"
`,
      { mode: 0o755 },
    );
    for (const status of ["0", "9"]) {
      const workspace = join(root, `project-${status}`);
      await mkdir(workspace);
      if (status === "9")
        await writeFile(join(workspace, "bunfig.toml"), "# root install policy\n");
      const result = await runInit(root, ["--workspace", workspace], {
        PATH: `${fakeBin}:/usr/bin:/bin`,
        INSTALL_STATUS: status,
      });
      expect(result.signalCode).toBeNull();
      expect(result.stderr).toContain(
        `install cwd=${workspace}/.botlake argv: <install> <--frozen-lockfile>`,
      );
      expect(result.stderr).toContain("install diagnostic");
      expect(await filesAt(workspace)).toHaveProperty(["lake.ts"]);
      if (status === "0") {
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ created: true, name: "project-0", workspace });
        expect(result.stderr).toContain("No root bun.lock and no root bunfig.toml found.");
      } else {
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("No root bun.lock found; root bunfig.toml found.");
        expect(result.stderr).toContain("failed: exit status 9; fix the install error");
      }
    }
  });
});

test("init follows workspace symlinks and reports unresolved platform paths", async () => {
  await temporary(async (root) => {
    const diskName = "FiXTure";
    const actual = join(root, diskName);
    await mkdir(join(actual, "child"), { recursive: true });
    await writeFile(join(actual, "bun.lock"), "root lock\n");
    const name = (await Bun.file(join(root, "fixture", "bun.lock")).exists())
      ? "fixture"
      : diskName;
    const workspace = actual;
    await mkdir(join(root, "nested"));
    await symlink(`../${name}/child`, join(root, "nested", "jump"));
    await symlink("nested/jump/..", join(root, "alias"));
    const missing = join(root, "missing");

    const init = await runInit(root, ["--workspace", "alias"], { BL_WORKSPACE: missing });
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toBe(`${JSON.stringify({ created: true, name: diskName, workspace })}\n`);
    expect(await filesAt(actual)).toHaveProperty(["lake.ts"]);

    const caller = join(root, "nested", "caller");
    const logicalCwd = join(root, "logical-caller");
    await mkdir(caller);
    await symlink(caller, logicalCwd);
    const repeat = await runInit(caller, ["--workspace", `../${name}`], { PWD: logicalCwd });
    expect(repeat.exitCode).toBe(0);
    expect(repeat.stdout).toBe(
      `${JSON.stringify({ created: false, name: diskName, workspace })}\n`,
    );

    const absent = await runInit(root, ["--workspace", join(missing, "child")]);
    expect(absent.exitCode).toBe(1);
    expect(absent.stdout).toBe("");
    expect(absent.stderr).toContain("NotFound: FileSystem.realPath");
    expect(absent.stderr).toContain(join(missing, "child"));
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
      "<&\\u003E",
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
      ['{"dependencies":{"other":42}}', 'package dependency "other" must be a string'],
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
      ["1", "signal: SIGTERM"],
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

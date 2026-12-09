import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { Effect } from "effect";

import { CommandPath, filesystemLayer } from "../src/adapters/filesystem.ts";
import { WorkspacePaths } from "../src/ports/workspace-paths.ts";

const find = Effect.runSync(CommandPath.pipe(Effect.provide(filesystemLayer)));
const { canonical } = Effect.runSync(WorkspacePaths.pipe(Effect.provide(filesystemLayer)));

test("PATH chooses the first executable regular file, skipping directories and non-executables", async () => {
  const root = await mkdtemp(join(tmpdir(), "command-path-"));
  try {
    const directory = join(root, "directory");
    const inactive = join(root, "inactive");
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(join(directory, "tool"), { recursive: true });
    for (const dir of [inactive, first, second]) {
      await mkdir(dir);
      const tool = join(dir, "tool");
      await writeFile(tool, "fixture\n");
      await chmod(tool, dir === inactive ? 0o600 : 0o700);
    }
    expect(
      await Effect.runPromise(find("tool", [directory, inactive, first, second].join(":"))),
    ).toBe(join(first, "tool"));
    const relativeFirst = relative(process.cwd(), first);
    await assert.rejects(
      Effect.runPromise(find("tool", `${relativeFirst}:${second}`)),
      /cannot run executable found relative to current directory/u,
    );
    for (const empty of ["", undefined]) {
      await assert.rejects(
        Effect.runPromise(find("tool", empty)),
        /executable file not found in \$PATH/u,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PATH follows entries as written; workspace resolution resolves aliases against cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "command-path-"));
  try {
    const target = join(root, "target");
    await mkdir(join(target, "nested"), { recursive: true });
    await symlink(join(target, "nested"), join(root, "link"));
    await writeFile(join(target, "tool"), "fixture\n", { mode: 0o700 });
    const entry = `${root}/link/..`;
    expect(await Effect.runPromise(find("tool", entry))).toBe(`${entry}/tool`);
    expect(await Effect.runPromise(canonical("link", root))).toBe(
      await Effect.runPromise(canonical(join(target, "nested"), "")),
    );
    await assert.rejects(Effect.runPromise(canonical("missing", root)), /NotFound.*realPath/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

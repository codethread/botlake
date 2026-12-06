import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { lookPath } from "../src/adapters/go-path.ts";

test("lookPath follows Go's exec.LookPath: first executable match, relative matches refused", () => {
  const root = mkdtempSync(join(tmpdir(), "look-path-"));
  const bin = join(root, "bin");
  const plain = join(root, "plain");
  mkdirSync(bin);
  mkdirSync(plain);
  mkdirSync(join(root, "tool"));
  writeFileSync(join(bin, "tool"), "");
  chmodSync(join(bin, "tool"), 0o755);
  writeFileSync(join(plain, "tool"), "");

  // A directory or a file without execute permission is skipped.
  expect(lookPath("tool", `${root}:${plain}:${bin}`)).toBe(join(bin, "tool"));
  expect(() => lookPath("tool", "")).toThrow('exec: "tool": executable file not found in $PATH');

  const cwd = process.cwd();
  process.chdir(bin);
  try {
    // An empty entry is ".", and the first match decides even when a later entry is absolute.
    for (const path of [`:${bin}`, `.:${bin}`])
      expect(() => lookPath("tool", path)).toThrow(
        'exec: "tool": cannot run executable found relative to current directory',
      );
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true });
  }
});

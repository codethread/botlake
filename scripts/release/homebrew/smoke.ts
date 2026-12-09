// Pre-tag: git archive --prefix=botlake/ HEAD | gzip -n > "$state/source.tar.gz"
// Generate a bundle from that archive with bundle.ts, then pass both archives to this test.
// Install nothing into Homebrew. Network is denied for the build, then allowed for the existing
// installed-CLI lifecycle smoke (botlake init resolves runtime dependencies from the registry).
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  cleanEnv,
  inTemp,
  patchInputs,
  requireTarget,
  run,
  unpack,
  verifyBundle,
} from "./sources.ts";

const [sourceArg, bundleArg, binArg, ...extra] = process.argv.slice(2);
assert.ok(
  sourceArg !== undefined &&
    sourceArg.length > 0 &&
    bundleArg !== undefined &&
    bundleArg.length > 0 &&
    extra.length === 0,
  "usage: bun smoke.ts SOURCE.tar.gz SOURCES.tar.gz [NEW_BIN_DIR]",
);
requireTarget();
const source = resolve(sourceArg);
const bundle = resolve(bundleArg);

inTemp((tmp) => {
  const root = join(tmp, "buildpath");
  unpack(source, root);
  const resource = join(root, "dependency-sources");
  unpack(bundle, resource);
  const version = verifyBundle(resource, root, source);
  for (const path of [
    "cli/Cargo.lock",
    "cli/botlake/bun.lock",
    ...patchInputs(root).map(([, patch]) => patch),
  ]) {
    const input = join(root, path);
    const original = readFileSync(input);
    appendFileSync(input, "\n");
    assert.throws(() => verifyBundle(resource, root), /sources bundle inputs do not match/u, path);
    writeFileSync(input, original);
  }

  const env = cleanEnv(tmp);
  const bin = binArg === undefined ? join(tmp, "prefix/bin") : resolve(binArg);
  // Retain exactly the binaries tested for a subsequent soak, never replace an installed pair.
  if (binArg !== undefined) mkdirSync(bin, { mode: 0o700 });
  run(
    [
      "/usr/bin/sandbox-exec",
      "-p",
      "(version 1) (allow default) (deny network*)",
      process.execPath,
      "scripts/release/homebrew/build.ts",
      resource,
      bin,
      version,
    ],
    { cwd: root, env },
  );

  assert.deepEqual(readdirSync(bin).toSorted(), ["bl", "botlake"]);
  const [bl, botlake] = [join(bin, "bl"), join(bin, "botlake")];
  const verify = (command: string, help: RegExp) => {
    const options = { cwd: tmp, env };
    run(["/usr/bin/codesign", "--verify", "--strict", command], options);
    assert.match(run([command, "--help"], options), help);
    const installedVersion: unknown = JSON.parse(run([command, "--version"], options));
    assert.partialDeepStrictEqual(installedVersion, {
      cli_version: version,
      cli_build_id: "development",
      protocol_version: 1,
    });
    return installedVersion;
  };
  assert.deepEqual(verify(bl, /^Usage:$/mu), verify(botlake, /^USAGE$/mu));
  assert.match(run([bl, "--completions", "zsh"], { cwd: tmp, env }), /compdef _bl bl/u);
  assert.match(run([botlake, "--completions", "zsh"], { cwd: tmp, env }), /#compdef botlake/u);
  assert.equal(
    run([botlake, "--version"], { cwd: tmp, env: { ...env, BUN_BE_BUN: "1" } }).trim(),
    Bun.version,
    "embedded Bun does not match the build toolchain",
  );
  process.stdout.write(
    run([process.execPath, join(root, "scripts/installed-cli-smoke.ts"), bin], {
      cwd: tmp,
      env,
    }),
  );
});

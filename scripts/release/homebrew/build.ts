// Homebrew's install phase. The resource has already been checksum-verified and unpacked.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";

import { requireTarget, run, supervisorDir, verifyBundle } from "./sources.ts";

const [bundleArg, binArg, version, ...extra] = process.argv.slice(2);
assert.ok(
  bundleArg !== undefined &&
    bundleArg.length > 0 &&
    binArg !== undefined &&
    binArg.length > 0 &&
    version !== undefined &&
    version.length > 0 &&
    extra.length === 0,
  "usage: bun build.ts SOURCES_DIR BIN_DIR VERSION",
);
requireTarget();
const root = resolve(import.meta.dirname, "../../..");
const bundle = resolve(bundleArg);
const bin = resolve(binArg);
assert.equal(verifyBundle(bundle, root), version, "formula version does not match the source");

const cargoConfig = join(root, "cli/.cargo");
mkdirSync(cargoConfig);
renameSync(join(bundle, "cargo-config.toml"), join(cargoConfig, "config.toml"));
renameSync(join(bundle, "vendor"), join(root, "cli/vendor"));
renameSync(join(bundle, "node_modules"), join(root, "node_modules"));
const supervisorModules = join(supervisorDir, "node_modules");
renameSync(join(bundle, supervisorModules), join(root, supervisorModules));

const state = mkdtempSync(join(root, ".brew-build-"));
const env = {
  ...process.env,
  CARGO_HOME: join(state, "cargo-home"),
  CARGO_TARGET_DIR: join(state, "cargo-target"),
  CARGO_NET_OFFLINE: "true",
  BUN_INSTALL_CACHE_DIR: join(state, "bun-cache"),
};
mkdirSync(env.CARGO_HOME);
mkdirSync(env.BUN_INSTALL_CACHE_DIR);
run([process.execPath, "scripts/build-cli.ts"], { cwd: root, env });

mkdirSync(bin, { recursive: true });
for (const name of ["botlake", "bl"]) {
  const executable = join(bin, name);
  copyFileSync(join(root, "out", name), executable);
  // Sign the final installed files ad hoc: no developer identity, signing keys or prebuilts.
  run(["/usr/bin/codesign", "--force", "--sign", "-", executable]);
  run(["/usr/bin/codesign", "--verify", "--strict", executable]);
}

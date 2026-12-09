// Render to a temporary botlake.rb first; never overwrite the live formula until verification.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { bundleName, inTemp, run, sha256, unpack, verifyBundle } from "./sources.ts";

const [tag, archiveArg, ...extra] = process.argv.slice(2);
assert.ok(
  tag !== undefined &&
    tag.length > 0 &&
    archiveArg !== undefined &&
    archiveArg.length > 0 &&
    extra.length === 0,
  "usage: bun render.ts vVERSION SOURCES.tar.gz",
);
assert.match(tag, /^v\d+\.\d+\.\d+$/u);
const repo = "https://github.com/codethread/botlake";
const sourceUrl = `${repo}/archive/refs/tags/${tag}.tar.gz`;
const archive = resolve(archiveArg);
const asset = `${bundleName(tag.slice(1))}.tar.gz`;
assert.equal(basename(archive), asset, "asset must be published under its versioned basename");

inTemp((tmp) => {
  // Fetch the canonical archive rather than accidentally assigning a local git archive's SHA to it.
  const source = join(tmp, "source.tar.gz");
  run(["/usr/bin/curl", "--disable", "-fsSL", sourceUrl, "-o", source]);
  const root = join(tmp, "source");
  const bundle = join(tmp, "bundle");
  unpack(source, root);
  unpack(archive, bundle);
  assert.equal(`v${verifyBundle(bundle, root, source)}`, tag);
  const values: Record<string, string> = {
    SOURCE_URL: sourceUrl,
    SOURCE_SHA256: sha256(source),
    BUNDLE_URL: `${repo}/releases/download/${tag}/${asset}`,
    BUNDLE_SHA256: sha256(archive),
  };
  const template = readFileSync(join(import.meta.dirname, "botlake.rb.in"), "utf8");
  const formula = template.replaceAll(/@([A-Z0-9_]+)@/gu, (token, key: string) => {
    const value = values[key];
    assert.ok(value !== undefined, `unrecognized formula token: ${token}`);
    return value;
  });
  process.stdout.write(formula);
});

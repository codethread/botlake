/**
 * Publish the checked-out runtime release to npm. An npm-v* tag runs this in .github/workflows/publish.yml,
 * where npm authenticates the workflow itself. It imports no installed package, so the only job allowed to
 * publish runs no dependency code. Rerunning is safe: versions npm already has are skipped.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  archiveName,
  firstHeading,
  integrity,
  manifestVersions,
  packTree,
  packumentOf,
  publicNames,
  registry,
} from "./release/packages.ts";
import { fail, record, succeeds } from "./release/shell.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "dry-run": { type: "boolean", default: false } },
});
const version = /^npm-v(\d+\.\d+\.\d+)$/u.exec(positionals[0] ?? "")?.[1];
if (version === undefined)
  fail("Usage: bun scripts/publish-runtime.ts npm-vVERSION [--dry-run]   (--dry-run only packs)");

const root = join(import.meta.dirname, "..");
if (!(await manifestVersions(root)).every((item) => item === version))
  fail(`The public manifests do not all carry ${version}`);
const heading = firstHeading(await readFile(join(root, "CHANGELOG.md"), "utf8"));
if (heading?.version !== version || heading.title === "Unreleased")
  fail(`CHANGELOG.md must open with a titled ## ${version} entry`);
if (!succeeds(["merge-base", "--is-ancestor", "HEAD", "origin/main"], root))
  fail("The tagged commit is not on origin/main");

const archives = await mkdtemp(join(tmpdir(), "botlake-publish-"));
try {
  await packTree(root, archives);
  for (const name of await publicNames(root)) {
    const spec = `${name}@${version}`;
    const archive = join(archives, archiveName(name, version));
    const packed = await integrity(archive);
    const served = record((await packumentOf(name))?.["versions"] ?? {})[version];
    if (served !== undefined) {
      if (record(record(served)["dist"])["integrity"] !== packed)
        throw new Error(`npm serves a different ${spec}; release a new version`);
      console.log(`${spec} is already on npm`);
    } else if (values["dry-run"]) console.log(`${spec} ${packed}`);
    else publish(spec, archive);
  }
} finally {
  await rm(archives, { recursive: true, force: true });
}

function publish(spec: string, archive: string): void {
  const child = Bun.spawnSync(
    ["npm", "publish", archive, "--registry", registry, "--access", "public", "--ignore-scripts"],
    { cwd: archives, stdout: "inherit", stderr: "pipe" },
  );
  const stderr = child.stderr.toString();
  console.error(stderr);
  if (child.exitCode === 0) console.log(`Published ${spec}`);
  // npm accepts a version minutes before it lists it, so a prompt rerun can meet its own publish.
  else if (/previously published|cannot publish over/iu.test(stderr))
    console.log(`${spec} was already accepted`);
  else throw new Error(`npm publish ${spec} failed`);
}

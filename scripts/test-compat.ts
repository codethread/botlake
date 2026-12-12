import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
  compatBinEnv,
  releasedCoreVersion,
  releasedSupervisorTag,
  source,
} from "../tests/blackbox/fixtures/system.ts";
import { buildSupervisor } from "./build-cli.ts";

// CLI and npm releases are independent. npm-v0.7.5 was current when v0.3.4 shipped.
const blTag = "v0.3.4";
const flags = Bun.argv.slice(2);
const legacyGoAdmin = flags[0] === "--legacy-go-admin";
if (flags.length !== (legacyGoAdmin ? 1 : 0))
  throw new Error("usage: bun scripts/test-compat.ts [--legacy-go-admin]");

const cases = [
  // Invocations, drain, start/stop/restart, and typed errors.
  "standalone-lake",
  "drain-compat",
  // Crash recovery and route publication.
  "pool",
  // The lake's process.* requests and handle continuity.
  "custody",
  // The lake's own peer resolve, invoke, and watch requests.
  "standalone-references",
];

const stage = await mkdtemp(join(tmpdir(), "botlake-compat-"));
try {
  const candidate = (await capture(["git", "rev-parse", "HEAD"])).trim();
  const released = (await capture(["git", "rev-parse", `${blTag}^{commit}`])).trim();
  console.log(
    `Candidate ${candidate}; released bl ${blTag} (${released}), Core ${releasedCoreVersion}`,
  );

  const archive = join(stage, "release.tar");
  await run([
    "git",
    "archive",
    "--output",
    archive,
    released,
    "cli/bl",
    // From the historical tag, not the candidate's cli/VERSION.
    "cli/internal/app/VERSION",
  ]);
  await run(["tar", "-xf", archive, "-C", stage]);
  const target = join(stage, "target");
  await run([
    "cargo",
    "build",
    "--locked",
    "--manifest-path",
    join(stage, "cli/bl/Cargo.toml"),
    "--target-dir",
    target,
  ]);
  const bl = join(stage, "bl");
  await copyFile(join(target, "debug/bl"), bl);
  await verifyTag(bl, blTag);

  const goAdmin = legacyGoAdmin ? await buildReleasedGoAdmin(stage) : undefined;
  await buildSupervisor(stage, candidate);
  await run(
    [
      "bun",
      "test",
      // The wire-version case edits installed Core; released peers lack the unary shutdown bound.
      "--test-name-pattern",
      "^(?!incompatible runner wire versions|restart abandons a cancellation-deaf unary without starting a replacement$)",
      ...(legacyGoAdmin ? ["go-admin-compat"] : cases).map(
        (file) => `tests/blackbox/${file}.test.ts`,
      ),
    ],
    { ...process.env, [compatBinEnv]: stage, BOTLAKE_TEST_GO_ADMIN: goAdmin },
  );
  if (!legacyGoAdmin) {
    const releasedSupervisor = await buildReleasedBunSupervisor(stage);
    await run(["bun", "test", "tests/blackbox/drain-compat.test.ts"], {
      ...process.env,
      [compatBinEnv]: stage,
      BOTLAKE_TEST_RELEASED_SUPERVISOR: releasedSupervisor,
    });
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}

async function buildReleasedBunSupervisor(destination: string): Promise<string> {
  const tag = releasedSupervisorTag;
  const commit = (await capture(["git", "rev-parse", `${tag}^{commit}`])).trim();
  console.log(`Released Bun supervisor ${tag} (${commit}) with packed candidate Core`);
  const release = join(destination, "bun-release");
  await mkdir(release);
  const archive = join(release, "source.tar");
  await run([
    "git",
    "archive",
    "--output",
    archive,
    commit,
    "cli",
    "patches",
    "scripts/build-cli.ts",
  ]);
  await run(["tar", "-xf", archive, "-C", release]);
  await run([
    "bun",
    "install",
    "--cwd",
    join(release, "cli/botlake"),
    "--frozen-lockfile",
    "--ignore-scripts",
  ]);
  await run(["bun", join(release, "scripts/build-cli.ts")]);
  const bin = join(release, "out");
  await verifyTag(join(bin, "botlake"), tag);
  return bin;
}

async function buildReleasedGoAdmin(destination: string): Promise<string> {
  const tag = "v0.3.5";
  const goRelease = (await capture(["git", "rev-parse", `${tag}^{commit}`])).trim();
  console.log(`Released Go admin ${tag} (${goRelease})`);
  const goSource = join(destination, "go-release");
  const goAdmin = join(destination, "released-go-admin");
  await mkdir(goSource);
  const archive = join(goSource, "source.tar");
  await run([
    "git",
    "archive",
    "--output",
    archive,
    goRelease,
    "cli/cmd",
    "cli/internal",
    "cli/go.mod",
    "cli/go.sum",
  ]);
  await run(["tar", "-xf", archive, "-C", goSource]);
  await run([
    "go",
    "-C",
    join(goSource, "cli"),
    "build",
    "-trimpath",
    "-o",
    goAdmin,
    "./cmd/botlake",
  ]);
  await verifyTag(goAdmin, tag);
  return goAdmin;
}

async function verifyTag(binary: string, tag: string): Promise<void> {
  const { cli_version: version } = z
    .object({ cli_version: z.string(), protocol_version: z.literal(1) })
    .parse(JSON.parse(await capture([binary, "--version"])));
  if (`v${version}` !== tag) throw new Error(`Expected ${binary} ${tag}, got ${version}`);
}

async function run(args: string[], env = process.env): Promise<void> {
  const code = await Bun.spawn(args, { cwd: source, env, stdout: "inherit", stderr: "inherit" })
    .exited;
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}`);
}

async function capture(args: string[]): Promise<string> {
  const child = Bun.spawn(args, { cwd: source, stdout: "pipe", stderr: "inherit" });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}`);
  return output;
}

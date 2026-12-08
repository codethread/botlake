import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { compatBinEnv, releasedCoreVersion, source } from "../tests/blackbox/fixtures/system.ts";
import { buildSupervisor } from "./build-cli.ts";

// CLI and npm releases are independent. npm-v0.7.5 was current when v0.3.4 shipped.
const blTag = "v0.3.4";
const cases = [
  // Invocations, drain, start/stop/restart, and typed errors.
  "standalone-lake",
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
  const { cli_version: version } = z
    .object({ cli_version: z.string(), protocol_version: z.literal(1) })
    .parse(JSON.parse(await capture([bl, "--version"])));
  if (`v${version}` !== blTag) throw new Error(`Expected released bl ${blTag}, got ${version}`);

  await buildSupervisor(stage, candidate);
  await run(
    [
      "bun",
      "test",
      // This case intentionally edits installed Core; it is not a released-peer test.
      "--test-name-pattern",
      "^(?!incompatible runner wire versions)",
      ...cases.map((file) => `tests/blackbox/${file}.test.ts`),
    ],
    { ...process.env, [compatBinEnv]: stage },
  );
} finally {
  await rm(stage, { recursive: true, force: true });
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

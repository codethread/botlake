import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const check = join(import.meta.dir, "../../scripts/check-home-env.sh");
const key = "BOTLAKE_HOME";

test("home lint rejects ordinary tracked assignments without flagging reads", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bl-home-lint-"));
  const seed = join(cwd, "seed.txt");
  try {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
    const writes = [
      `export ${key}=/tmp/fixture`,
      `export ${key}==fixture`,
      `declare -x ${key}=/tmp/fixture`,
      `export OTHER="two words" ${key}=/tmp/fixture`,
      `OTHER='two words' ${key}=/tmp/fixture botlake status`,
      `OTHER=two\\ words ${key}=/tmp/fixture botlake status`,
      `${key}=/tmp/fixture botlake status`,
      `command env ${key}=/tmp/fixture botlake status`,
      `env ${key}=/tmp/fixture botlake status`,
      `env -i -u BL_HOME ${key}=/tmp/fixture botlake status`,
      `if env HOME=/tmp/scratch ${key}=/tmp/fixture botlake status; then echo ready; fi`,
      `const env = { ${key}: "/tmp/fixture" };`,
      `process.env.${key} = "/tmp/fixture";`,
      `os.environ["${key}"] = "/tmp/fixture"`,
      `os.putenv("${key}", "/tmp/fixture")`,
      `os.environ.setdefault("${key}", "/tmp/fixture")`,
      `std::env::set_var("${key}", "/tmp/fixture");`,
    ];
    await Bun.write(seed, writes.join("\n"));
    expect(Bun.spawnSync(["git", "add", "seed.txt"], { cwd }).exitCode).toBe(0);
    const refused = Bun.spawnSync(["bash", check], { cwd });
    expect(refused.exitCode, refused.stderr.toString()).toBe(1);
    expect(refused.stdout.toString().trim().split("\n")).toEqual(
      writes.map((line, index) => `seed.txt:${index + 1}:${line}`),
    );

    await Bun.write(
      seed,
      [
        `echo "$${key}: printed, not set"`,
        `[[ "$line" == ${key}=* ]]`,
        `const inspected = process.env["${key}"];`,
        `if (process.env.${key} === "/tmp/fixture") inspect();`,
        `os.getenv("${key}")`,
      ].join("\n"),
    );
    const accepted = Bun.spawnSync(["bash", check], { cwd });
    expect(accepted.exitCode, accepted.stderr.toString()).toBe(0);
    expect(accepted.stdout.toString()).toBe("");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

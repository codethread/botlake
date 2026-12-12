import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "../../scripts/check-bun-types.ts");

test("the @types/bun check fails when any resolved version differs from the mise bun pin", async () => {
  const mismatch = await check("1.4.5", { "@types/bun": "1.4.4" });
  expect(mismatch.exitCode).toBe(1);
  expect(mismatch.stderr).toContain("@types/bun resolves to 1.4.4 but mise.toml pins bun 1.4.5");

  const split = await check("1.4.5", {
    "@types/bun": "1.4.5",
    "@botlake/supervisor/@types/bun": "1.4.4",
  });
  expect(split.exitCode).toBe(1);
  expect(split.stderr).toContain(
    "@botlake/supervisor/@types/bun resolves to 1.4.4 but mise.toml pins bun 1.4.5",
  );
  expect(split.stderr).not.toContain("\n@types/bun resolves");

  const match = await check("1.4.5", {
    "@types/bun": "1.4.5",
    "@botlake/supervisor/@types/bun": "1.4.5",
  });
  expect(match.exitCode).toBe(0);
  expect(match.stdout).toContain("@types/bun 1.4.5 matches the bun pin");
});

async function check(pin: string, resolved: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "bun-types-pin-"));
  try {
    await writeFile(join(root, "mise.toml"), `[tools]\nbun = "${pin}"\nrust = "1.100.1"\n`);
    const packages = Object.entries(resolved)
      .map(
        ([key, version]) =>
          `    "${key}": ["@types/bun@${version}", "", { "dependencies": { "bun-types": "${version}" } }, "sha512-x"],\n`,
      )
      .join("");
    await writeFile(
      join(root, "bun.lock"),
      `{\n  "lockfileVersion": 1,\n  "packages": {\n${packages}  },\n}\n`,
    );
    const child = Bun.spawn(["bun", script, root], { stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

export async function buildCli(destination: string, profile: "dev" | "release" = "release") {
  const output = resolve(destination);
  await mkdir(output, { recursive: true });
  await run(
    [
      "go",
      "build",
      ...(profile === "dev" ? ["-trimpath"] : []),
      "-o",
      join(output, "botlake"),
      "./cmd/botlake",
    ],
    join(root, "cli"),
    profile === "dev" ? { ...process.env, GOPROXY: "off" } : process.env,
  );
  const messages = await run(
    [
      "cargo",
      "build",
      "--locked",
      "--bin",
      "bl",
      "--message-format=json-render-diagnostics",
      profile === "release" ? "--release" : "--quiet",
    ],
    join(root, "cli/bl"),
  );
  await run(["install", "-m", "755", executable(messages), join(output, "bl")], root);
}

function executable(messages: string): string {
  // Cargo reports the actual output path, including configured target dirs and triples.
  for (const line of messages.split("\n")) {
    if (!line.startsWith("{")) continue;
    const message: unknown = JSON.parse(line);
    if (
      typeof message === "object" &&
      message !== null &&
      "reason" in message &&
      message.reason === "compiler-artifact" &&
      "executable" in message &&
      typeof message.executable === "string"
    )
      return message.executable;
  }
  throw new Error("Cargo did not report an executable for bl");
}

async function run(argv: string[], cwd: string, env = process.env): Promise<string> {
  const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "inherit" });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`${argv.join(" ")} failed in ${cwd} (exit ${code})`);
  return stdout;
}

if (import.meta.main) await buildCli(join(root, "out"));

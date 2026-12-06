import { versionLine } from "./version.ts";

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === "--version") {
  process.stdout.write(versionLine());
} else if (args.length === 1 && args[0] === "start") {
  const { start } = await import("./start.ts");
  process.exitCode = await start();
} else {
  const command = ["botlake", ...args].join(" ");
  process.stderr.write(`error [cli]: ${command} is not implemented in the Bun build\n`);
  process.exitCode = 1;
}

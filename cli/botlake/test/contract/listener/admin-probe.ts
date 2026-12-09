import { relay } from "../../../src/entrypoints/client.ts";
import { printFailure } from "../../../src/entrypoints/output.ts";

const [operation, mode, deadlines] = process.argv.slice(2);
if (deadlines === "short") {
  globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
    apply(schedule, _receiver, [fn, timeout, ...args]: [() => void, number?, ...unknown[]]) {
      process.stderr.write(`deadline ${timeout}\n`);
      return schedule(fn, timeout !== undefined && timeout > 1000 ? 40 : timeout, ...args);
    },
  });
}

try {
  if (mode === "stall") await relay("status", "", { fill: "x".repeat(4 * 1024 * 1024 - 512) });
  else if (operation === undefined || operation === "") await relay("status");
  else await relay(operation, "target", { env: { Z: "<&>", A: "first" } });
} catch (error) {
  printFailure(error);
  process.exitCode = 1;
}

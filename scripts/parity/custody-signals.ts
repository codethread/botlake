import { deepStrictEqual } from "node:assert";
import { join } from "node:path";

import type { Host, Trace } from "./trace.ts";

async function generatedTable(path: string) {
  const source = await Bun.file(path).text();
  const definitions = /\nvar signals = \[\.\.\.\]string\{\n([\s\S]+?)\n\}/u.exec(source)?.[1];
  if (definitions === undefined) throw new Error(`No generated Go signal table in ${path}`);
  const names = new Map<number, string>();
  for (const line of definitions.split("\n")) {
    const [, number, name] = /^\s*(\d+):\s*"([^"\\]*)",$/u.exec(line) ?? [];
    if (number === undefined || name === undefined)
      throw new Error(`Invalid Go signal table entry in ${path}: ${line}`);
    names.set(Number(number), name);
  }
  return Array.from({ length: 67 }, (_, index) => {
    const number = index - 1;
    return { number, name: names.get(number) ?? `signal ${number}` };
  });
}

// custody.go uses syscall.Signal.String(), not libc strsignal or Go's x/sys/unix.
// Read the selected Go toolchain's generated tables for both targets, apply the
// fallback from syscall_unix.go, then check every row of the native target via
// the actual Go API. Both tables are part of every capture regardless of host OS.
export async function captureSignalTables(host: Host, trace: Trace): Promise<void> {
  async function go(...args: string[]) {
    const child = Bun.spawn(["go", ...args], { env: host.env, stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (status !== 0 || child.signalCode !== null)
      throw new Error(
        `go ${args.join(" ")} failed (${status}, ${String(child.signalCode)}): ${stderr}`,
      );
    return stdout;
  }

  const root = (await go("env", "GOROOT")).trim();
  const native: unknown = JSON.parse(await go("run", join(import.meta.dir, "custody-signals.go")));
  for (const os of ["darwin", "linux"]) {
    const tables = join(root, "src", "syscall");
    const rows = await generatedTable(join(tables, `zerrors_${os}_arm64.go`));
    const amd64 = await generatedTable(join(tables, `zerrors_${os}_amd64.go`));
    deepStrictEqual(rows, amd64, `Go signal names differ by architecture on ${os}`);
    if (process.platform === os)
      deepStrictEqual(rows, native, `Go API differs from its generated ${os} signal table`);
    trace.add(`signal-names-${os}`, { signals: rows });
  }
}

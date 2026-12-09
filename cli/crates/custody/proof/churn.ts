/**
 * One round of Bun and Node child-process churn; every child must report its own exit exactly.
 * Self-contained on purpose: probe.ts ships `churn.toString()` to Workers, so the main thread and
 * the Workers run the identical workload without another bundled entrypoint.
 */
export async function churn(width: number): Promise<number> {
  const { spawn } = await import("node:child_process");
  const check = (what: string, got: number | null, want: number): void => {
    if (got !== want) throw new Error(`${what} reported exit ${String(got)}, expected ${want}`);
  };
  const bun = Array.from({ length: width }, async (_, i) => {
    const child = Bun.spawn(["/bin/sh", "-c", `exit ${3 + (i % 5)}`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    check("Bun.spawn", await child.exited, 3 + (i % 5));
  });
  const node = Array.from({ length: width }, async (_, i) => {
    const { promise, resolve } = Promise.withResolvers<number | null>();
    spawn("/bin/sh", ["-c", `exit ${7 + (i % 3)}`], { stdio: "ignore" }).on("close", resolve);
    check("child_process.spawn", await promise, 7 + (i % 3));
  });
  await Promise.all([...bun, ...node]);
  return width * 2;
}

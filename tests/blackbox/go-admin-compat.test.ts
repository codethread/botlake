import { expect, test } from "bun:test";
import { join } from "node:path";

import { assertFixtureHome, disruptsSupervisor } from "../../cli/botlake/test/fixtures/home.ts";
import { system, type System } from "./fixtures/system.ts";

// Only the explicit legacy peer proof provides the released admin binary.
const goAdmin = process.env["BOTLAKE_TEST_GO_ADMIN"];
if (goAdmin !== undefined) {
  test("released Go v0.3.5 and candidate Bun admins agree against the Bun supervisor", async () => {
    const host = await system();
    try {
      const path = await host.workspace("admin-peer", ["./bin.ts"]);
      await Bun.write(
        join(path, "bin.ts"),
        `export default {
  name: "compat-bin",
  activate(ctx) {
    ctx.bin("sample", {
      description: "Compatibility sample",
      exec: { path: "/usr/bin/printf" },
      build: { argv: ["/bin/sh", "-c", ":"], cwd: ${JSON.stringify(path)} },
    });
  },
};`,
      );
      const workspace = ["--workspace", path];
      const startLake = ["lake", "start", ...workspace];
      const stopLake = ["lake", "stop", ...workspace];
      const run = (admin: "go" | "bun", args: string[]) =>
        runAdmin(host, admin === "go" ? goAdmin : host.botlakeBin, args);
      const compare = async (args: string[], between?: () => Promise<unknown>) => {
        const go: unknown = JSON.parse(await run("go", args));
        await between?.();
        expect(JSON.parse(await run("bun", args))).toEqual(go);
        console.log(`${args.join(" ")} → ${JSON.stringify(go)}`);
      };

      // Exercise both forms from stopped, not the idempotent already-running path.
      await compare([...startLake, "--install"], () => host.botlake(stopLake));
      await host.botlake(stopLake);
      await compare(startLake, () => host.botlake(stopLake));

      // Read the same live state without masking even the pid fields.
      await compare(["status"]);
      await compare(["host-status"]);
      await compare(["lake", "list"]);
      await compare(["lake", "status", ...workspace]);
      await compare(["lake", "info", ...workspace]);
      await compare([
        "lake",
        "eval",
        ...workspace,
        "--timeout",
        "10s",
        'return await api.call("bins", {command:"list"});',
      ]);
      await compare(["bin", "build", ...workspace, "sample"]);
      const binRun = ["bin", "run", ...workspace, "sample", "compat %s\\n", "sample"];
      const output = await run("go", binRun);
      expect(output).toBe("compat sample\n");
      expect(await run("bun", binRun)).toBe(output);
      console.log(`${binRun.join(" ")} → ${JSON.stringify(output)}`);
      const addEnv = ["env", "add", "BOTLAKE_COMPAT_SAMPLE=value"];
      const removeEnv = ["env", "remove", "BOTLAKE_COMPAT_SAMPLE"];
      await compare(addEnv, () => host.botlake(removeEnv));
      await compare(["env", "add", "BOTLAKE_COMPAT_SAMPLE="], () => host.botlake(addEnv));
      await compare(removeEnv, () => host.botlake(["env", "add", "BOTLAKE_COMPAT_SAMPLE="]));
      await compare(["restart-host"]);
      await compare(["lake", "restart", ...workspace]);
      await compare(["bin", "list", ...workspace]);

      await compare(stopLake, () => host.botlake(startLake));
      const stopping = { stopping: true };
      const stop = async (stopDaemon: System["stopSupervisor"], admin: "go" | "bun") => {
        let reply: unknown;
        await stopDaemon(async () => {
          reply = JSON.parse(await run(admin, ["stop"]));
        });
        expect(reply).toEqual(stopping);
      };
      await stop((issueStop) => host.stopSupervisor(issueStop), "go");
      const fresh = await host.startSupervisor(host.env);
      await stop((issueStop) => fresh.stop(issueStop), "bun");
      console.log(`stop → ${JSON.stringify(stopping)} (both daemons exited 0)`);
    } finally {
      await host.close();
    }
  }, 120_000);
}

async function runAdmin(host: System, admin: string, args: string[]): Promise<string> {
  if (disruptsSupervisor(args))
    assertFixtureHome(JSON.parse(await runAdmin(host, admin, ["status"])), host.home);
  const child = Bun.spawn([admin, ...args], {
    cwd: host.dir,
    env: host.env,
    timeout: 30_000,
    killSignal: "SIGKILL",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${admin} ${args.join(" ")} exited ${code}: ${stderr}`);
  if (stderr !== "") console.log(`${admin} ${args.join(" ")} stderr: ${JSON.stringify(stderr)}`);
  return stdout;
}

import { expect, test } from "bun:test";
import { join } from "node:path";

import { compatBinEnv, requestLine, system, type System } from "./fixtures/system.ts";

// The compatibility runner supplies both compiled admins. The normal blackbox suite does not
// build historical releases.
const compatBin = process.env[compatBinEnv];
if (compatBin !== undefined) {
  const goAdmin = join(compatBin, "botlake-go");
  for (const supervisor of ["bun", "go"] as const) {
    test(`released Go and candidate Bun admins agree against the ${supervisor} supervisor`, async () => {
      const host = await system({ supervisor, admin: "bun" });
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
          runAdmin(host, admin === "go" ? goAdmin : host.adminBin, args);
        const compare = async (args: string[], between?: () => Promise<unknown>) => {
          const go: unknown = JSON.parse(await run("go", args));
          await between?.();
          expect(JSON.parse(await run("bun", args))).toEqual(go);
          console.log(`${supervisor}: ${args.join(" ")} → ${JSON.stringify(go)}`);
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
        console.log(`${supervisor}: ${binRun.join(" ")} → ${JSON.stringify(output)}`);
        const addEnv = ["env", "add", "BOTLAKE_COMPAT_SAMPLE=value"];
        const removeEnv = ["env", "remove", "BOTLAKE_COMPAT_SAMPLE"];
        await compare(addEnv, () => host.botlake(removeEnv));
        await compare(["env", "add", "BOTLAKE_COMPAT_SAMPLE="], () => host.botlake(addEnv));
        await compare(removeEnv, () => host.botlake(["env", "add", "BOTLAKE_COMPAT_SAMPLE="]));
        await compare(["restart-host"]);
        await compare(["lake", "restart", ...workspace]);

        // Neither admin CLI can emit null in the outer invoke envelope. Test that frame
        // directly against both endpoints; bin and eval above cover the real admin paths.
        const nullInvoke: unknown = JSON.parse(
          await host.wire(
            requestLine({
              protocol_version: 1,
              request_id: "compat-null-invoke",
              operation: "invoke",
              workspace: path,
              payload: null,
            }),
          ),
        );
        expect(nullInvoke).toEqual({
          ok: false,
          error: { type: "error", code: "botlake", message: "invoke payload must be an object" },
        });
        console.log(`${supervisor}: raw invoke payload=null → ${JSON.stringify(nullInvoke)}`);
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
        console.log(`${supervisor}: stop → ${JSON.stringify(stopping)} (both daemons exited 0)`);
      } finally {
        await host.close();
      }
    }, 120_000);
  }
}

async function runAdmin(host: System, admin: string, args: string[]): Promise<string> {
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

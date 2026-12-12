import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertFixtureHome,
  fixtureEnv,
  type FixtureEnv,
} from "../../cli/botlake/test/fixtures/home.ts";
import { builtCli, executables } from "./fixtures/executables.ts";
import { source, system, type Supervisor } from "./fixtures/system.ts";

type Env = Record<string, string | undefined>;
const managedRun = { BL_RUN_REFERENCE: "012-test-agent:fixture" };

test("botlake refuses misnamed home variables before dispatch, including empty values", async () => {
  const { botlake } = executables(await builtCli());
  const dir = await mkdtemp(join(tmpdir(), "bl-home-"));
  try {
    for (const [args, name, value, env] of [
      [["status"], "BOTLAKE_HOME", join(dir, "offline"), { HOME: dir }],
      [["--version"], "BOTLAKE_HOME", "", fixtureEnv(join(dir, "offline"), { HOME: dir })],
      [["status"], "BOTLAKE_DIR", "", { HOME: dir }],
      [["status"], "BL_DIR", "", { HOME: dir }],
    ] as const) {
      const result = await run(botlake, args, dir, { ...env, [name]: value });
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: `error [cli]: $${name} is not recognized; unset it and use $BL_HOME instead\n`,
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a managed stop decides the serving-home check before the account lookup", async () => {
  const home = await mkdtemp(join(tmpdir(), "bl-home-order-"));
  const env = fixtureEnv(home, { HOME: home, ...managedRun });
  const received: unknown[] = [];
  let servingHome: string | undefined;
  try {
    // This fixture only answers status; it cannot perform a stop.
    await using server = createServer((socket) => {
      let request = "";
      socket.on("data", (chunk: Buffer) => {
        request += chunk.toString("utf8");
        if (!request.endsWith("\n")) return;
        received.push(JSON.parse(request));
        socket.end(
          `${JSON.stringify({ ok: true, result: { pid: process.pid, home: servingHome } })}\n`,
        );
      });
    });
    server.listen(join(home, "botlake.sock"));
    await once(server, "listening");
    const accountError = new Error("fixture account lookup failed");
    const legacy = await runAccountProbe(["stop"], home, env, accountError);
    expect(legacy).toMatchObject({ code: 1, stdout: "" });
    expect(legacy.stderr).toContain("predates the home check");
    expect(legacy.stderr).toContain("--allow-default-home");
    expect(legacy.stderr).not.toContain(accountError.message);

    servingHome = await realpath(home);
    const current = await runAccountProbe(["stop"], home, env, accountError);
    expect(current).toMatchObject({ code: 1, stdout: "" });
    expect(current.stderr).toContain(accountError.message);
    expect(received).toHaveLength(2);
    expect(received).toMatchObject([{ operation: "status" }, { operation: "status" }]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

test("destructive commands leave live fixture supervisors and lakes alone on home refusal", async () => {
  const host = await system();
  const account = join(host.dir, "account");
  const protectedHome = join(account, ".botlake");
  const protectedEnv = fixtureEnv(protectedHome, host.env);
  const protectedAdmin = fixtureAdmin(host.botlakeBin, host.dir, protectedEnv);
  let second: Supervisor | undefined;
  try {
    const kept = await host.workspace("kept", []);
    const other = await host.workspace("other", []);
    await host.botlake(["lake", "start", "--workspace", other]);
    second = await host.startSupervisor(protectedEnv);
    await protectedAdmin(["lake", "start", "--workspace", kept]);
    const before = await protectedAdmin(["status"]);
    const sibling = await host.botlake(["status"]);
    assertFixtureHome(before, protectedHome, second.pid);
    assertFixtureHome(sibling, host.home);
    const runningPid: unknown = expect.any(Number);
    expect(before).toMatchObject({
      lakePids: { [await realpath(kept)]: runningPid },
      members: [{ path: await realpath(kept), name: "kept" }],
    });
    expect(sibling).toMatchObject({
      lakePids: { [await realpath(other)]: runningPid },
      members: [{ path: await realpath(other), name: "other" }],
    });
    const typo = "BOTLAKE_HOME";
    const misspelled = await run(host.botlakeBin, ["stop"], host.dir, {
      ...protectedEnv,
      [typo]: host.home,
    });
    expect(misspelled).toMatchObject({ code: 1, stdout: "" });
    expect(misspelled.stderr).toContain(`$${typo} is not recognized`);
    expect(await protectedAdmin(["status"])).toEqual(before);
    expect(await host.botlake(["status"])).toEqual(sibling);

    const alias = join(host.dir, "aliased-socket");
    await mkdir(alias);
    await symlink(join(protectedHome, "botlake.sock"), join(alias, "botlake.sock"));
    const malformedHome = join(host.dir, "not-a-directory");
    await Bun.write(malformedHome, "fixture file");

    for (const [args, caller] of [
      [["stop"], { ...protectedEnv, ...managedRun, HOME: "" }],
      [["restart-host"], { ...protectedEnv, ...managedRun, HOME: host.dir }],
      [
        ["lake", "stop", "--workspace", kept],
        { ...protectedEnv, ...managedRun, HOME: malformedHome },
      ],
      [["lake", "restart", "--workspace", kept], { ...protectedEnv, ...managedRun }],
    ] as const) {
      assertFixtureHome(
        await fixtureAdmin(host.botlakeBin, host.dir, caller)(["status"]),
        protectedHome,
        second.pid,
      );
      // Substitute only the account lookup. Even a missing guard can only reach the verified fixture.
      const refused = await runAccountProbe(args, host.dir, caller, account);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toContain("default supervisor home from a managed agent run");
      expect(refused.stderr).toContain("--allow-default-home");
      expect(await protectedAdmin(["status"])).toEqual(before);
      expect(await host.botlake(["status"])).toEqual(sibling);
    }

    const aliased = fixtureEnv(alias, protectedEnv);
    assertFixtureHome(
      await fixtureAdmin(host.botlakeBin, host.dir, aliased)(["status"]),
      protectedHome,
      second.pid,
    );
    const mismatch = await run(
      host.botlakeBin,
      ["restart-host", "--allow-default-home"],
      host.dir,
      aliased,
    );
    expect(mismatch).toMatchObject({ code: 1, stdout: "" });
    expect(mismatch.stderr).toContain("but the supervisor reports");
    expect(await protectedAdmin(["status"])).toEqual(before);
    expect(await host.botlake(["status"])).toEqual(sibling);

    await host.stopSupervisor(async () => {
      // Explicit, distinct BL_HOME still works even if the caller's HOME names a file.
      const managed = fixtureAdmin(host.botlakeBin, host.dir, {
        ...host.env,
        ...managedRun,
        HOME: malformedHome,
      });
      expect(await managed(["stop"])).toEqual({ stopping: true });
    });
    expect(await protectedAdmin(["status"])).toEqual(before);
    await second.stop(async () => {
      const allowed = await runAccountProbe(
        ["stop", "--allow-default-home"],
        host.dir,
        { ...protectedEnv, ...managedRun },
        account,
      );
      expect(allowed).toEqual({ code: 0, stdout: '{"stopping":true}\n', stderr: "" });
    });
  } finally {
    try {
      await second?.stop();
    } finally {
      await host.close();
    }
  }
}, 60_000);

function runAccountProbe(
  args: readonly string[],
  cwd: string,
  env: FixtureEnv,
  account: string | Error,
) {
  const lookup =
    typeof account === "string"
      ? `() => ${JSON.stringify(account)}`
      : `() => { throw new Error(${JSON.stringify(account.message)}); }`;
  const main = pathToFileURL(join(source, "cli/botlake/src/entrypoints/main.ts")).href;
  const native = new URL("../adapters/native.ts", main).href;
  return run(
    process.execPath,
    [
      "--no-env-file",
      "-e",
      `
    import { mock } from "bun:test";
    mock.module(${JSON.stringify(native)}, () => ({ loadNative: () => ({ accountHome: ${lookup} }) }));
    process.argv = [process.execPath, ${JSON.stringify(main)}, ...${JSON.stringify(args)}];
    await import(${JSON.stringify(main)});
  `,
    ],
    cwd,
    env,
  );
}

function fixtureAdmin(binary: string, dir: string, env: FixtureEnv) {
  return async (args: string[], signal?: AbortSignal): Promise<unknown> => {
    const result = await run(binary, args, dir, env, signal);
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
}

async function run(
  binary: string,
  args: readonly string[],
  cwd: string,
  env: Env,
  signal?: AbortSignal,
) {
  const child = Bun.spawn([binary, ...args], {
    cwd,
    env,
    ...(signal === undefined ? {} : { signal }),
    timeout: 5_000,
    killSignal: "SIGKILL",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { code, stdout, stderr };
}

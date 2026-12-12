import { expect, test } from "bun:test";
import { mkdir, readdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { stopBudgetMs } from "../../cli/botlake/src/domain/lake/member.ts";
import { assertFixtureHome, fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { eventually } from "./assert.ts";
import { compatBinEnv, releasedCoreVersion, type Supervisor, system } from "./fixtures/system.ts";

async function run(
  binary: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([binary, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("standalone lake publishes only after readiness and reports packed provenance", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("standalone", ["@botlake/extension-batteries"]);
    const started = await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(started).toMatchObject({ name: "standalone" });
    const status = z
      .object({ pid: z.number() })
      .parse(await host.botlake(["lake", "status", "--workspace", workspace]));
    expect(status.pid).toBeGreaterThan(0);
    expect(status.pid).not.toBe(process.pid);

    const socket = (await readdir(host.home)).find((file) => /^l-[a-f0-9]+\.sock$/u.test(file));
    if (socket === undefined) throw new Error("Expected the fixture's live runner socket");
    const wrongGeneration = await fetch("http://lake/v1/invoke", {
      unix: join(host.home, socket),
      method: "POST",
      body: JSON.stringify({
        workspace: await realpath(workspace),
        generation: "not-the-live-generation",
        request_id: "generation-guard",
        name: "node",
        input: { command: "add", title: "Not admitted" },
      }),
    });
    expect(wrongGeneration.status).toBe(400);
    expect(await wrongGeneration.json()).toMatchObject({ code: "generation" });

    expect(
      await host.bl("standalone", "node", { command: "add", title: "Owned by Bun" }),
    ).toMatchObject({
      title: "Owned by Bun",
    });
    expect(await host.bl("standalone", "node", { command: "list" })).toMatchObject({ total: 1 });
    const info = z
      .object({
        extensions: z.array(
          z.object({
            name: z.string(),
            source: z.string(),
            packageJson: z.string(),
            version: z.string(),
          }),
        ),
      })
      .loose()
      .parse(await host.botlake(["lake", "info", "--workspace", "standalone"]));
    expect(info).toMatchObject({
      path: await realpath(workspace),
      name: "standalone",
      configPath: join(await realpath(workspace), ".botlake/lake.ts"),
      packageJson: join(await realpath(workspace), ".botlake/package.json"),
    });
    if (process.env[compatBinEnv] !== undefined)
      expect(info).toHaveProperty("coreVersion", releasedCoreVersion);
    expect(info.extensions).toHaveLength(1);
    const extension = info.extensions[0];
    if (extension === undefined) throw new Error("Expected Batteries provenance");
    expect(extension.name).toBe("batteries");
    expect(extension.source).toContain("@botlake/extension-batteries/src/index.ts");
    expect(extension.packageJson).toContain("@botlake/extension-batteries/package.json");
    expect(extension.version).toBe(
      z.object({ version: z.string() }).parse(await Bun.file(extension.packageJson).json()).version,
    );
  } finally {
    await host.close();
  }
}, 60000);

const inspected = z.object({
  members: z.array(z.object({ path: z.string(), state: z.string() }).loose()),
});

/** Runs every step, in order, whether or not an earlier one threw; returns the failures. */
async function attempt(steps: (() => Promise<unknown>)[]): Promise<{ error: unknown }[]> {
  const failures: { error: unknown }[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push({ error });
    }
  }
  return failures;
}

test("standalone unary calls survive silence and preserve typed restart outcomes", async () => {
  const host = await system();
  // The supervisor reports the member as draining once it admits the restart. A cancelled handler
  // then holds the drain open until the test writes `release`, so Core versions that cancel at
  // once stay draining while the test probes it, as ones that wait out a grace period do.
  const release = join(host.dir, "slow-release");
  // Every client and restart launched below. Teardown settles them whatever fails first, and a
  // failure of one ends the marker waits with its own error rather than an unhandled rejection.
  const launched: Promise<unknown>[] = [];
  let launchFailure: { error: unknown } | undefined;
  const launch = <T>(call: Promise<T>): Promise<T> => {
    launched.push(call);
    call.catch((error: unknown) => {
      launchFailure ??= { error };
    });
    return call;
  };
  // Polls until `reached` holds; a launched call or restart that fails ends the wait with its error.
  const until = (what: string, reached: () => Promise<boolean>) =>
    eventually(what, async () => {
      if (launchFailure !== undefined) throw launchFailure.error;
      return reached();
    });
  const appears = (path: string) => until(`${path} to appear`, () => Bun.file(path).exists());
  let failure: { error: unknown } | undefined;
  try {
    const workspace = await host.workspace("restart-unary", ["./slow.ts"]);
    const marker = join(host.dir, "slow-started");
    await Bun.write(
      join(workspace, "slow.ts"),
      `import {defineOp} from "@botlake/core";
import {setTimeout as delay} from "node:timers/promises";
import {z} from "zod";
export default {name:"slow",activate(ctx){ctx.register(defineOp({name:"slow",input:z.compile(z.object({ms:z.number(),value:z.string()})),output:z.compile(z.string()),cli:{description:"slow unary"},async handler(input,_ctx,call){await Bun.write(${JSON.stringify(marker)},input.value);try{await delay(input.ms,undefined,{signal:call.signal});}catch(error){if(!call.signal.aborted)throw error;while(!(await Bun.file(${JSON.stringify(release)}).exists()))await delay(10);throw error;}return input.value;}}));}};`,
    );
    const sibling = await host.workspace("restart-sibling", ["@botlake/extension-batteries"]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    await host.botlake(["lake", "start", "--workspace", sibling]);
    const initial = z
      .object({ pid: z.number() })
      .parse(await host.botlake(["lake", "status", "--workspace", workspace]));

    const completed = launch(host.bl("restart-unary", "slow", { ms: 100, value: "completed" }));
    await appears(marker);
    const firstRestart = launch(host.botlake(["lake", "restart", "--workspace", workspace]));
    expect(await completed).toBe("completed");
    await firstRestart;

    await rm(marker, { force: true });
    const interrupted = launch(
      host.cli(
        [
          "--json",
          "--workspace",
          "restart-unary",
          "--input",
          JSON.stringify({ ms: 10_000, value: "interrupted" }),
          "slow",
        ],
        false,
      ),
    );
    await appears(marker);
    const restart = launch(host.botlake(["lake", "restart", "--workspace", workspace]));
    const lake = await realpath(workspace);
    await until("the old member to report draining", async () =>
      inspected
        .parse(await host.botlake(["inspect"]))
        .members.some((member) => member.path === lake && member.state === "draining"),
    );
    expect(await host.bl("restart-sibling", "node", { command: "list" })).toMatchObject({
      total: 0,
    });
    const rejected = String(
      await host.cli(
        [
          "--json",
          "--workspace",
          "restart-unary",
          "--input",
          JSON.stringify({ ms: 0, value: "new" }),
          "slow",
        ],
        false,
      ),
    );
    expect(JSON.parse(rejected)).toMatchObject({
      code: "lake-restarting",
      details: { delivery: "not-admitted", workspace: await realpath(workspace) },
    });
    await Bun.write(release, "");
    expect(JSON.parse(String(await interrupted))).toMatchObject({
      code: "lake-restarting",
      details: { delivery: "uncertain", workspace: await realpath(workspace) },
    });
    await restart;
    const replacement = z
      .object({ pid: z.number() })
      .parse(await host.botlake(["lake", "status", "--workspace", workspace]));
    expect(replacement.pid).not.toBe(initial.pid);
    expect(await host.bl("restart-unary", "slow", { ms: 0, value: "replacement" })).toBe(
      "replacement",
    );
    // Domain deadlines, not HTTP inactivity, govern a handler awaiting its result.
    expect(await host.bl("restart-unary", "slow", { ms: 15_000, value: "quiet result" })).toBe(
      "quiet result",
    );
  } catch (error) {
    failure = { error };
  }
  // Release the held drain, settle every launched call and restart, then stop the fixture, so a
  // failed probe cannot send stop into a pending restart. Each step runs even if another throws;
  // a teardown failure surfaces only when the body passed, never in place of its error.
  const teardown = await attempt([
    () => Bun.write(release, ""),
    () => Promise.allSettled(launched),
    () => host.close(),
  ]);
  const reported = failure ?? teardown[0];
  if (reported !== undefined) throw reported.error;
}, 60000);

test("restart abandons a cancellation-deaf unary without starting a replacement", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("restart-deaf", ["./deaf.ts"]);
    const trace = join(host.dir, "restart-deaf.log");
    await Bun.write(
      join(workspace, "deaf.ts"),
      `import { appendFileSync } from "node:fs";
import { defineOp } from "@botlake/core";
import { z } from "zod";
const note = (step) => appendFileSync(${JSON.stringify(trace)}, step + "\\n");
export default { name: "deaf", activate(ctx) {
  note("activated");
  ctx.register(defineOp({ name: "deaf-handler", input: z.null(), output: z.null(),
    cli: { description: "Park regardless of cancellation" }, handler() {
      note("entered");
      return new Promise(() => {});
    }
  }));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const status = z.object({ pid: z.number() });
    const old = status.parse(await host.botlake(["lake", "status", "--workspace", workspace]));
    const client = host.bl("restart-deaf", "deaf-handler", null, false);
    const recorded = Bun.file(trace);
    await eventually("the handler to enter", async () =>
      (await recorded.text()).includes("entered"),
    );
    expect(await recorded.text()).toBe("activated\nentered\n");

    const began = performance.now();
    const failure = await host.botlake(["lake", "restart", "--workspace", workspace], false);
    // Product budget: the runner answers inside the host's stop window.
    expect(performance.now() - began).toBeLessThan(stopBudgetMs);
    expect(failure).toContain("Shutdown abandoned unary invocation deaf-handler");
    expect(failure).not.toContain("shutdown timed out");
    await client;
    expect(await recorded.text()).toBe("activated\nentered\n");
    expect(await host.botlake(["lake", "list"])).toEqual([]);
    expect(() => process.kill(old.pid, 0)).toThrow();

    await host.botlake(["lake", "start", "--workspace", workspace]);
    const replacement = status.parse(
      await host.botlake(["lake", "status", "--workspace", workspace]),
    );
    expect(replacement.pid).not.toBe(old.pid);
  } finally {
    await host.close();
  }
}, 60_000);

test("real bl streams items and reports a typed terminal when restart interrupts it", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("restart-stream", ["./stream.ts"]);
    await Bun.write(
      join(workspace, "stream.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"stream",activate(ctx){ctx.register(defineOp({name:"numbers",stream:true,input:z.compile(z.object({count:z.number(),delay:z.number()})),output:z.compile(z.number()),cli:{description:"stream numbers"},async *handler(input){for(let value=0;value<input.count;value++){yield value;await Bun.sleep(input.delay);}}}));}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);

    const finite = await run(
      host.blBin,
      ["--workspace", "restart-stream", "--input", '{"count":3,"delay":1}', "numbers"],
      host.env,
    );
    expect(finite).toEqual({ code: 0, stdout: "0\n1\n2\n", stderr: "" });

    const interrupted = run(
      host.blBin,
      [
        "--json",
        "--workspace",
        "restart-stream",
        "--input",
        '{"count":100,"delay":100}',
        "numbers",
      ],
      host.env,
    );
    await Bun.sleep(250);
    await host.botlake(["lake", "restart", "--workspace", workspace]);
    const result = await interrupted;
    expect(result.code).not.toBe(0);
    expect(result.stdout).toStartWith("0\n1\n");
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "lake-restarting",
      details: { delivery: "uncertain", workspace: await realpath(workspace) },
    });
  } finally {
    await host.close();
  }
}, 60000);

test("process custody survives restart failure and is cleaned up by orderly supervisor shutdown", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("custody-restart", ["./custody.ts"]);
    const gracefulPid = join(host.dir, "graceful.pid");
    const forcedPid = join(host.dir, "forced.pid");
    const launches = join(host.dir, "launches");
    await Bun.write(
      join(workspace, "custody.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
const gracefulPid=${JSON.stringify(gracefulPid)};
const forcedPid=${JSON.stringify(forcedPid)};
const launches=${JSON.stringify(launches)};
export default {name:"custody",async activate(ctx){
const graceful=await ctx.processes.launch({owner:"custody-fixture",key:"graceful",command:["sh","-c",\`echo $$ > \${JSON.stringify(gracefulPid)}; echo graceful >> \${JSON.stringify(launches)}; exec sleep 1000\`]});
const forced=await ctx.processes.launch({owner:"custody-fixture",key:"forced",command:["sh","-c",\`echo $$ > \${JSON.stringify(forcedPid)}; echo forced >> \${JSON.stringify(launches)}; trap '' TERM; while :; do :; done\`]});
while(!(await Bun.file(gracefulPid).exists())||!(await Bun.file(forcedPid).exists()))await Bun.sleep(10);
ctx.register(defineOp({name:"custody-status",input:z.compile(z.object({})),output:z.compile(z.object({handle:z.string(),pid:z.number(),launches:z.number(),phases:z.array(z.string())})),cli:{description:"custody status"},async handler(){return {handle:graceful.handle,pid:Number((await Bun.file(gracefulPid).text()).trim()),launches:(await Bun.file(launches).text()).trim().split("\\n").length,phases:[(await ctx.processes.get(graceful.handle)).phase,(await ctx.processes.get(forced.handle)).phase]};}}));
}};`,
    );
    const configPath = join(workspace, ".botlake/lake.ts");
    const config = await Bun.file(configPath).text();
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const statusSchema = z.object({
      handle: z.string(),
      pid: z.number(),
      launches: z.number(),
      phases: z.array(z.string()),
    });
    const initial = statusSchema.parse(await host.bl("custody-restart", "custody-status", {}));
    expect(initial.launches).toBe(2);
    expect(initial.phases).toEqual(["running", "running"]);

    await Bun.write(configPath, 'throw new Error("replacement-broken");');
    expect(await host.botlake(["lake", "restart", "--workspace", workspace], false)).toContain(
      "replacement-broken",
    );
    expect(() => process.kill(initial.pid, 0)).not.toThrow();

    await Bun.write(configPath, config);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const adopted = statusSchema.parse(await host.bl("custody-restart", "custody-status", {}));
    expect(adopted).toEqual(initial);

    const forcedProcessPid = Number((await Bun.file(forcedPid).text()).trim());
    const shutdownStarted = performance.now();
    await host.stopSupervisor();
    while (performance.now() - shutdownStarted < 10_000) {
      try {
        process.kill(forcedProcessPid, 0);
        await Bun.sleep(25);
      } catch {
        break;
      }
    }
    expect(performance.now() - shutdownStarted).toBeGreaterThanOrEqual(1900);
    expect(() => process.kill(initial.pid, 0)).toThrow();
    expect(() => process.kill(forcedProcessPid, 0)).toThrow();
  } finally {
    await host.close();
  }
}, 60000);

test("incompatible runner wire versions fail before publication and release the lease", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("wire-version", ["./activation.ts"]);
    const marker = join(host.dir, "activated");
    await Bun.write(
      join(workspace, "activation.ts"),
      `export default {name:"activation",async activate(){await Bun.write(${JSON.stringify(marker)},"activated");}};`,
    );
    const version = join(workspace, "node_modules/@botlake/core/src/runtime/workspace-config.ts");
    const source = await Bun.file(version).text();
    expect(source).toContain("export const lakeWireVersion = 1;");
    await Bun.write(
      version,
      source.replace("export const lakeWireVersion = 1;", "export const lakeWireVersion = 2;"),
    );
    expect(await host.botlake(["lake", "start", "--workspace", workspace], false)).toContain(
      "incompatible lake wire protocol: supervisor lakeWireVersion=1, lake lakeWireVersion=2",
    );
    expect(await host.botlake(["lake", "list"])).toEqual([]);
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await Bun.file(join(workspace, ".botlake/world.db")).exists()).toBe(false);
    await Bun.write(version, source);
    expect(await host.botlake(["lake", "start", "--workspace", workspace])).toMatchObject({
      name: "wire-version",
    });
    expect(await Bun.file(marker).exists()).toBe(true);
  } finally {
    await host.close();
  }
}, 60000);

test("the host watchdog kills a blocked runner and releases its lease", async () => {
  const host = await system();
  const secondHome = join(host.dir, "forced-second-home");
  let second: Supervisor | undefined;
  try {
    const workspace = await host.workspace("forced-stop", ["./stuck.ts"]);
    // Core bounds an unsettled Promise itself. Block the disposable runner's event loop
    // so this still proves the supervisor's hard timeout and lease release.
    await Bun.write(
      join(workspace, "stuck.ts"),
      `export default {name:"stuck",activate(ctx){ctx.resource({start(){},stop(){
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }});}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const status = z
      .object({ pid: z.number() })
      .parse(await host.botlake(["lake", "status", "--workspace", workspace]));
    expect(await host.botlake(["lake", "stop", "--workspace", workspace], false)).toContain(
      "shutdown timed out",
    );
    expect(() => process.kill(status.pid, 0)).toThrow();

    await mkdir(secondHome);
    const secondEnv = fixtureEnv(secondHome, host.env);
    second = await host.startSupervisor(secondEnv);
    expect(
      (await run(host.botlakeBin, ["lake", "start", "--workspace", workspace], secondEnv)).code,
    ).toBe(0);
    await second.stop();
    second = undefined;
  } finally {
    second?.kill();
    await host.close();
    await rm(secondHome, { recursive: true, force: true });
  }
}, 60000);

test("the runtime lease descriptor is not inherited by an unrelated child", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("lease-child", ["./descriptor.ts"]);
    await Bun.write(
      join(workspace, "descriptor.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"descriptor",activate(ctx){ctx.register(defineOp({name:"lease-fd",input:z.compile(z.object({})),output:z.compile(z.string()),cli:{description:"lease fd"},async handler(){const child=Bun.spawn(["sh","-c","test -e /dev/fd/4 && printf inherited || printf closed"],{stdout:"pipe",stderr:"pipe"});const output=await new Response(child.stdout).text();await child.exited;return output;}}));}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl("lease-child", "lease-fd", {})).toBe("closed");
  } finally {
    await host.close();
  }
}, 60000);

test("failed and competing starts do not publish or retain the database lease", async () => {
  const host = await system();
  const secondHome = join(host.dir, "second-home");
  let second: Supervisor | undefined;
  try {
    const first = await host.workspace("first", []);
    const { version: coreVersion } = z
      .object({ version: z.string() })
      .parse(await Bun.file(join(first, "node_modules/@botlake/core/package.json")).json());
    const duplicate = await host.workspace("duplicate", []);
    await Bun.write(
      join(duplicate, ".botlake/lake.ts"),
      'import {createLake} from "@botlake/core"; export const lake=createLake({name:"first",extensions:[]});',
    );
    await host.botlake(["lake", "start", "--workspace", first]);
    expect(await host.botlake(["lake", "start", "--workspace", duplicate], false)).toContain(
      "duplicate workspace name",
    );

    const broken = await host.workspace("broken", []);
    await Bun.write(join(broken, ".botlake/lake.ts"), 'throw new Error("bad-config");');
    expect(await host.botlake(["lake", "start", "--workspace", broken], false)).toContain(
      "bad-config",
    );
    expect(await host.botlake(["lake", "list"])).toEqual([
      { path: await realpath(first), name: "first", coreVersion, lakeWireVersion: 1 },
    ]);

    await mkdir(secondHome);
    const secondEnv = fixtureEnv(secondHome, host.env);
    second = await host.startSupervisor(secondEnv);
    const alias = join(host.dir, "first-alias");
    await symlink(first, alias);
    const rejected = await run(host.botlakeBin, ["lake", "start", "--workspace", alias], secondEnv);
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("already owned by another supervisor");

    await host.botlake(["lake", "stop", "--workspace", first]);
    expect(
      (await run(host.botlakeBin, ["lake", "start", "--workspace", alias], secondEnv)).code,
    ).toBe(0);
    const secondStatus = await run(host.botlakeBin, ["status"], secondEnv);
    expect(secondStatus.code).toBe(0);
    assertFixtureHome(JSON.parse(secondStatus.stdout), secondHome, second.pid);
    expect(
      (await run(host.botlakeBin, ["lake", "stop", "--workspace", alias], secondEnv)).code,
    ).toBe(0);
    await second.stop();
    second = undefined;
  } finally {
    second?.kill();
    await host.close();
    await rm(secondHome, { recursive: true, force: true });
  }
}, 60000);

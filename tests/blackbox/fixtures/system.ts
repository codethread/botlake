import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { executables } from "./executables.ts";

export const source = resolve(import.meta.dir, "../../..");

type Env = Record<string, string | undefined>;

export interface Supervisor {
  pid: number;
  /** Stops through the admin CLI; throws if the watchdog had to kill the process. */
  stop(): Promise<void>;
  /** Last-resort cleanup after a failed test; a no-op once stopped. */
  kill(): void;
}

interface System {
  dir: string;
  home: string;
  /** Selected by BOTLAKE_SUPERVISOR; only ever runs `start`. */
  supervisorBin: string;
  /** Selected by BOTLAKE_ADMIN; also the `botlake` found through PATH. */
  adminBin: string;
  blBin: string;
  env: Env;
  packages: Record<string, string>;
  workspace(name: string, extensions: string[]): Promise<string>;
  botlake(args: string[], ok?: boolean): Promise<unknown>;
  bl(workspace: string, op: string, input: unknown, ok?: boolean): Promise<unknown>;
  cli(args: string[], ok?: boolean): Promise<unknown>;
  /** Starts another supervisor, for tests that need a second home. */
  startSupervisor(env: Env): Promise<Supervisor>;
  /** Sends exactly these bytes on one supervisor connection and returns the reply. */
  wire(bytes: string | Uint8Array): Promise<string>;
  stopSupervisor(): Promise<void>;
  close(): Promise<void>;
}

/** One newline-terminated JSON request, for `wire`. */
export function requestLine(request: unknown): string {
  return `${JSON.stringify(request)}\n`;
}

export async function install(path: string, dependencies: Record<string, string>): Promise<void> {
  await Bun.write(
    join(path, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies,
      // Bun's offline peer resolver needs tarball overrides for unpublished packages.
      overrides: Object.fromEntries(
        Object.entries(dependencies).filter(([name]) => name.startsWith("@botlake/")),
      ),
    }),
  );
  const child = Bun.spawn(["bun", "install", "--ignore-scripts"], {
    cwd: path,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(error);
}

export async function system(): Promise<System> {
  const dir = await mkdtemp(join(tmpdir(), "botlake-system-"));
  const home = join(dir, "botlake");
  const { supervisor: supervisorBin, admin: adminBin, bl } = await executables();
  // PATH finds the selected admin as `botlake`. Tests may add fake programs beside `blBin`.
  const bin = join(dir, "bin");
  const blBin = join(bin, "bl");
  await mkdir(bin);
  await symlink(adminBin, join(bin, "botlake"));
  await symlink(bl, blBin);

  async function pack(path: string, name: string): Promise<string> {
    const tarball = join(dir, `${name}.tgz`);
    const child = Bun.spawn(["bun", "pm", "pack", "--ignore-scripts", "--filename", tarball], {
      cwd: join(source, path),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(error);
    return `file:${tarball}`;
  }
  const core = await pack("packages/core", "core");
  const packages: Record<string, string> = {
    "@botlake/core": core,
    "@botlake/native-session": await pack("packages/native-session", "native-session"),
  };
  for (const name of [
    "batteries",
    "identity",
    "mail",
    "mail-identity",
    "mail-agents",
    "references",
    "diary",
    "cron",
    "flags",
    "agents",
    "ct-config",
    "work",
    "work-agents",
    "work-auto-bot",
    "workflow",
  ])
    packages[`@botlake/extension-${name}`] = await pack(`extensions/${name}`, name);
  packages["@botlake/identity"] = await pack("plugins/identity", "native-identity");

  const engine = join(dir, "engine");
  await install(engine, { "@botlake/core": core });
  const env = {
    ...process.env,
    BL_ACTOR: "fixture",
    BL_WORKSPACE: undefined,
    BL_HOME: home,
    BL_CORE: join(engine, "node_modules/@botlake/core"),
    BL_BIN: blBin,
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
  };

  async function startSupervisor(supervisorEnv: Env): Promise<Supervisor> {
    const daemon = Bun.spawn([supervisorBin, "start"], {
      env: supervisorEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = new Response(daemon.stderr).text();
    const reader = daemon.stdout.getReader();
    const first = await reader.read();
    reader.releaseLock();
    if (!new TextDecoder().decode(first.value).includes('"ready":true')) {
      daemon.kill("SIGKILL");
      throw new Error(`${supervisorBin} start did not become ready:\n${await stderr}`);
    }
    return {
      pid: daemon.pid,
      async stop() {
        // Go allows a lake 10 s to reply stopped, so a stuck lake can hold `stop` that long.
        // On timeout the watchdog kills the supervisor and the admin `stop` alike.
        const watchdog = new AbortController();
        const timer = setTimeout(() => {
          watchdog.abort();
          daemon.kill("SIGKILL");
        }, 20000);
        let failure: Error | undefined;
        try {
          if (daemon.exitCode === null && daemon.signalCode === null)
            await run(adminBin, ["stop"], true, supervisorEnv, watchdog.signal);
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          daemon.kill("SIGKILL");
        }
        await daemon.exited;
        clearTimeout(timer);
        if (watchdog.signal.aborted)
          throw new Error(`Supervisor ${daemon.pid} did not stop within 20 s:\n${await stderr}`, {
            cause: failure,
          });
        if (failure !== undefined) throw failure;
      },
      kill() {
        if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
      },
    };
  }
  const supervisor = await startSupervisor(env).catch(async (error: unknown) => {
    await rm(dir, { recursive: true, force: true });
    throw error;
  });

  async function run(
    binary: string,
    args: string[],
    ok = true,
    runEnv: Env = env,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const child = Bun.spawn([binary, ...args], {
      cwd: dir,
      env: runEnv,
      ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" as const }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (!ok) {
      if (code === 0) throw new Error(`Expected failure: ${args.join(" ")}`);
      return error;
    }

    if (code !== 0) {
      const hostLog = Bun.file(join(home, "host.log"));
      throw new Error(
        `${args.join(" ")}: ${error}\n${(await hostLog.exists()) ? await hostLog.text() : ""}`,
      );
    }

    return JSON.parse(output);
  }
  return {
    dir,
    home,
    supervisorBin,
    adminBin,
    blBin,
    env,
    packages,
    async workspace(name, extensions) {
      const path = join(dir, name);
      await mkdir(join(path, ".botlake"), { recursive: true });
      await Bun.write(
        join(path, ".botlake/package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          dependencies: { ...packages, zod: "^4.6.7" },
        }),
      );
      const imports = extensions.map(
        (specifier, index) =>
          `import extension${index} from ${JSON.stringify(specifier.startsWith(".") ? `../${specifier.slice(2)}` : specifier)};`,
      );
      await Bun.write(
        join(path, ".botlake/lake.ts"),
        `${imports.join("\n")}\nimport {createLake} from "@botlake/core";\nexport const lake=createLake({name:${JSON.stringify(name)},extensions:[${extensions.map((_, index) => `extension${index}`).join(",")}]});\n`,
      );
      await install(path, { ...packages, zod: "^4.6.7" });
      return path;
    },
    botlake: (args, ok) => run(adminBin, args, ok),
    bl: (workspace, op, input, ok) =>
      run(blBin, ["--workspace", workspace, "--input", JSON.stringify(input), op], ok),
    cli: (args, ok) => run(blBin, args, ok),
    startSupervisor,
    wire(bytes) {
      return new Promise((resolveResult, reject) => {
        const connection = createConnection({ path: join(home, "botlake.sock") });
        connection.setEncoding("utf8");
        let buffer = "";
        connection.setTimeout(5000, () => {
          connection.destroy(new Error("Wire response timed out"));
        });
        connection.on("connect", () => {
          connection.write(bytes);
        });
        connection.on("data", (chunk: string) => {
          buffer += chunk;
        });
        connection.on("end", () => {
          resolveResult(buffer);
          connection.destroy();
        });
        connection.on("error", reject);
      });
    },
    stopSupervisor: () => supervisor.stop(),
    async close() {
      try {
        await supervisor.stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

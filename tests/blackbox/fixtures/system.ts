import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { executables, type Executables, type Pairing } from "./executables.ts";

export const source = resolve(import.meta.dir, "../../..");

export const compatBinEnv = "BOTLAKE_TEST_COMPAT_BIN";
export const releasedCoreVersion = "0.7.5";
const releasedPackages = {
  "@botlake/core": releasedCoreVersion,
  "@botlake/extension-batteries": "0.7.5",
  "@botlake/extension-identity": "0.7.5",
  "@botlake/extension-references": "0.7.5",
  "@botlake/extension-work": "0.7.5",
};

type Env = Record<string, string | undefined>;
type FixturePackages = { "@botlake/core": string } & Record<string, string>;

export interface Supervisor {
  pid: number;
  /** Stop through the admin CLI (or a supplied wire request). A signal, nonzero exit or watchdog fails the test. */
  stop(issueStop?: () => Promise<void>): Promise<void>;
  /** Last-resort cleanup after a failed test; a no-op once stopped. */
  kill(): void;
}

export interface System {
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
  /** Send exactly these bytes, optionally end the write half, and read UTF-8 through peer EOF. */
  wire(bytes: string | Uint8Array, halfClose?: boolean, timeoutMs?: number): Promise<string>;
  stopSupervisor(issueStop?: () => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

/** One newline-terminated JSON request, for `wire`. */
export function requestLine(request: unknown): string {
  return `${JSON.stringify(request)}\n`;
}

export async function install(
  path: string,
  dependencies: Record<string, string>,
  commandTimeoutMs?: number,
): Promise<void> {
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
    ...watchdog(commandTimeoutMs),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(error);
}

function watchdog(ms: number | undefined) {
  return ms === undefined ? {} : { timeout: ms, killSignal: "SIGKILL" as const };
}

async function within<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function system(pairing?: Pairing): Promise<System> {
  const compatBin = process.env[compatBinEnv];
  if (compatBin === undefined) return systemWithExecutables(await executables(pairing));
  const compatAdmin = (selected: "go" | "bun" | undefined) =>
    join(compatBin, selected === "go" ? "botlake-go" : "botlake");
  return createSystem(
    {
      supervisor: compatAdmin(pairing?.supervisor),
      admin: compatAdmin(pairing?.admin),
      bl: join(compatBin, "bl"),
    },
    {
      packages: releasedPackages,
    },
  );
}

/** Exercise already-built artifacts (e.g. a clean-archive candidate) without rebuilding them. */
export async function systemWithExecutables(
  bins: Executables,
  commandTimeoutMs?: number,
): Promise<System> {
  return createSystem(bins, { commandTimeoutMs });
}

interface FixtureOptions {
  packages?: FixturePackages;
  commandTimeoutMs?: number | undefined;
}

async function createSystem(bins: Executables, options: FixtureOptions): Promise<System> {
  const dir = await mkdtemp(join(tmpdir(), "botlake-system-"));
  try {
    return await setup(dir, bins, options);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function setup(dir: string, bins: Executables, options: FixtureOptions): Promise<System> {
  const { commandTimeoutMs } = options;
  const home = join(dir, "botlake");
  const { supervisor: supervisorBin, admin: adminBin, bl } = bins;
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
      ...watchdog(commandTimeoutMs),
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(error);
    return `file:${tarball}`;
  }
  async function packWorkspacePackages(): Promise<FixturePackages> {
    const packages: FixturePackages = {
      "@botlake/core": await pack("packages/core", "core"),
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
    return packages;
  }

  const packages = options.packages ?? (await packWorkspacePackages());
  const engine = join(dir, "engine");
  await install(engine, { "@botlake/core": packages["@botlake/core"] }, commandTimeoutMs);
  const env = {
    ...process.env,
    BL_ACTOR: "fixture",
    // Tests opt into session audience explicitly; inheriting it puts a plain-text startup warning in the supervisor log.
    BL_AUDIENCE: undefined,
    BL_WORKSPACE: undefined,
    BL_OTLP_ENDPOINT: undefined,
    BL_HOME: home,
    BL_CORE: join(engine, "node_modules/@botlake/core"),
    BL_BIN: blBin,
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
  };

  let supervisorCount = 0;
  async function startSupervisor(supervisorEnv: Env): Promise<Supervisor> {
    // Keep diagnostics without waiting for stderr EOF from any descendants.
    const stderr = Bun.file(join(dir, `supervisor-${++supervisorCount}.stderr`));
    const daemon = Bun.spawn([supervisorBin, "start"], {
      env: supervisorEnv,
      stdout: "pipe",
      stderr,
    });
    const running = () => daemon.exitCode === null && daemon.signalCode === null;
    const kill = () => {
      if (running()) daemon.kill("SIGKILL");
    };
    const reader = daemon.stdout.getReader();
    const readReady = async () => {
      const expected = '{"ready":true}\n';
      let line = "";
      while (line.length < expected.length) {
        const { done, value } = await reader.read();
        if (done) throw new Error("EOF before the supervisor ready line");
        // Check the exact bytes through LF and reject a bad prefix without buffering more.
        line += Buffer.from(value).toString("latin1", 0, expected.length - line.length);
        if (!expected.startsWith(line))
          throw new Error(`Invalid supervisor ready line: ${JSON.stringify(line)}`);
      }
    };
    try {
      await within(readReady(), 10_000, "No supervisor ready line within 10 s");
    } catch (cause) {
      kill();
      await daemon.exited;
      throw new Error(`${supervisorBin} start did not become ready:\n${await stderr.text()}`, {
        cause,
      });
    } finally {
      reader.releaseLock();
    }

    async function stop(issueStop?: () => Promise<void>): Promise<void> {
      const admin = new AbortController();
      const stopAndWait = async () => {
        if (running()) {
          if (issueStop === undefined)
            await run(adminBin, ["stop"], true, supervisorEnv, admin.signal);
          else await issueStop();
        }
        await daemon.exited;
      };
      try {
        await within(stopAndWait(), 20_000, `Supervisor ${daemon.pid} did not stop within 20 s`);
      } catch (error) {
        admin.abort();
        // Signal only our daemon. Give this independent shutdown the full 10 s lake
        // stop budget plus time for custody cleanup before escalating to SIGKILL.
        if (running()) {
          daemon.kill("SIGTERM");
          const timer = setTimeout(kill, 20_000);
          try {
            await daemon.exited;
          } finally {
            clearTimeout(timer);
          }
        }
        throw error;
      }
      if (daemon.signalCode !== null || daemon.exitCode !== 0)
        throw new Error(
          `Supervisor ${daemon.pid} exited ${daemon.signalCode ?? String(daemon.exitCode)}:\n${await stderr.text()}`,
        );
    }

    let stopping: Promise<void> | undefined;
    return { pid: daemon.pid, stop: (issueStop) => (stopping ??= stop(issueStop)), kill };
  }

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
      ...watchdog(commandTimeoutMs),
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

  const supervisor = await startSupervisor(env);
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
      await install(path, { ...packages, zod: "^4.6.7" }, commandTimeoutMs);
      return path;
    },
    botlake: (args, ok) => run(adminBin, args, ok),
    bl: (workspace, op, input, ok) =>
      run(blBin, ["--workspace", workspace, "--input", JSON.stringify(input), op], ok),
    cli: (args, ok) => run(blBin, args, ok),
    startSupervisor,
    wire(bytes, halfClose = false, timeoutMs = 5000) {
      return new Promise((resolveResult, reject) => {
        const connection = createConnection({ path: join(home, "botlake.sock") });
        const chunks: Buffer[] = [];
        connection.setTimeout(timeoutMs, () => {
          connection.destroy(new Error("Wire response timed out"));
        });
        connection.on("connect", () => {
          if (halfClose) connection.end(bytes);
          else connection.write(bytes);
        });
        connection.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        connection.on("end", () => {
          try {
            resolveResult(
              new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                Buffer.concat(chunks),
              ),
            );
          } catch (cause) {
            reject(new Error("Non-UTF-8 wire response", { cause }));
          } finally {
            connection.destroy();
          }
        });
        connection.on("error", reject);
      });
    },
    stopSupervisor: (issueStop) => supervisor.stop(issueStop),
    async close() {
      try {
        await supervisor.stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

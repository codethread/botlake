import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Host } from "./trace.ts";

interface Options {
  program?: "bl";
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  terminal?: "stdout" | "stderr";
  interruptAfter?: string;
}

function utf8(): TextDecoder {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
}

async function read(stream: ReadableStream<Uint8Array>, onText?: (text: string) => void) {
  const decoder = utf8();
  let output = "";
  for await (const chunk of stream) {
    output += decoder.decode(chunk, { stream: true });
    onText?.(output);
  }
  return output + decoder.decode();
}

export function commands(host: Host) {
  // Keep the selected binaries and Bun, but not user configuration or shell settings.
  const env = {
    BL_HOME: host.home,
    BL_CORE: host.env["BL_CORE"],
    BL_BIN: host.blBin,
    BL_ACTOR: "parity-cli",
    HOME: host.dir,
    PATH: `${dirname(host.blBin)}:${dirname(process.execPath)}:/usr/bin:/bin`,
    TMPDIR: host.env["TMPDIR"],
    TERM: "xterm-256color",
    LC_ALL: "C",
    TZ: "UTC",
  };

  return async function run(args: string[], options: Options = {}) {
    const argv = [options.program === "bl" ? host.blBin : host.adminBin, ...args];
    const watchdog = AbortSignal.timeout(30_000);
    const spawnOptions = {
      cwd: options.cwd ?? host.dir,
      env: { ...env, ...options.env },
      signal: watchdog,
      killSignal: "SIGKILL" as const,
    };
    const checkWatchdog = () => {
      if (watchdog.aborted) throw new Error(`Parity CLI watchdog expired: ${argv.join(" ")}`);
    };
    if (options.terminal !== undefined) {
      // Bun attaches all three descriptors to the PTY. Redirect just the other
      // output descriptor before exec so ANSI, CRLF and stream ownership survive.
      const other = join(host.dir, "cli-other-descriptor");
      const shell =
        options.terminal === "stdout"
          ? 'other=$1; shift; exec "$@" 2>"$other"'
          : 'other=$1; shift; exec "$@" >"$other"';
      const ended = Promise.withResolvers<void>();
      const decoder = utf8();
      let output = "";
      const child = Bun.spawn(["/bin/sh", "-c", shell, "parity-pty", other, ...argv], {
        ...spawnOptions,
        terminal: {
          cols: 64,
          rows: 30,
          data(_, bytes) {
            output += decoder.decode(bytes, { stream: true });
          },
          exit() {
            ended.resolve();
          },
        },
      });
      try {
        await Promise.all([child.exited, ended.promise]);
        checkWatchdog();
        const terminal = output + decoder.decode();
        const redirected = utf8().decode(await Bun.file(other).arrayBuffer());
        return {
          exitCode: child.exitCode,
          signalCode: child.signalCode,
          stdout: options.terminal === "stdout" ? terminal : redirected,
          stderr: options.terminal === "stderr" ? terminal : redirected,
        };
      } finally {
        child.terminal?.close();
        await rm(other, { force: true });
      }
    }

    const child = Bun.spawn(argv, {
      ...spawnOptions,
      stdin: new Blob([options.input ?? ""]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const marker = options.interruptAfter;
    let interrupt: "SIGINT" | null = null;
    const [stdout, stderr] = await Promise.all([
      read(child.stdout),
      read(
        child.stderr,
        marker === undefined
          ? undefined
          : (text) => {
              if (interrupt === null && text.includes(marker)) {
                child.kill("SIGINT");
                interrupt = "SIGINT";
              }
            },
      ),
      child.exited,
    ]);
    checkWatchdog();
    return {
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      stdout,
      stderr,
      ...(marker === undefined ? {} : { interrupt }),
    };
  };
}

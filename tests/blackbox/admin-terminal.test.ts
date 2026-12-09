import { expect, test } from "bun:test";
import { join } from "node:path";

import { z } from "zod";

import { system } from "./fixtures/system.ts";

type Host = Awaited<ReturnType<typeof system>>;

/** An admin command on a pseudo-terminal, typed into like an interactive shell. */
function terminal(host: Host, args: string[]) {
  const decoder = new TextDecoder();
  const ended = Promise.withResolvers<void>();
  const waiters: { text: string; resolve: () => void }[] = [];
  let output = "";
  const child = Bun.spawn([host.botlakeBin, ...args], {
    cwd: host.dir,
    env: { ...host.env, TERM: "xterm-256color", NO_COLOR: "1", BL_ERROR_FORMAT: "plain" },
    terminal: {
      cols: 80,
      rows: 24,
      data(_, bytes) {
        output += decoder.decode(bytes, { stream: true });
        for (const waiter of waiters.filter(({ text }) => output.includes(text))) waiter.resolve();
      },
      exit() {
        ended.resolve();
      },
    },
  });
  const session = {
    child,
    output: () => output.replaceAll("\r\n", "\n"),
    /** Resolves once `text` has been printed; fails the test after `ms`. */
    printed: (text: string, ms = 20_000) =>
      output.includes(text)
        ? Promise.resolve()
        : within(
            new Promise<void>((resolve) => {
              waiters.push({ text, resolve });
            }),
            ms,
            () => `timed out waiting for ${JSON.stringify(text)} in:\n${output}`,
          ),
    interrupt() {
      child.terminal?.write("\u0003");
    },
    async finished(ms = 30_000) {
      await within(
        Promise.all([child.exited, ended.promise]),
        ms,
        () => `no exit after:\n${output}`,
      );
      child.terminal?.close();
      return session.output();
    },
    /** Teardown whatever the test left running: the command and any evaluator group it printed. */
    stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      const pids = /pids (\d+) /u.exec(output);
      if (pids !== null) killGroup(Number(pids[1]));
      child.terminal?.close();
    },
  };
  sessions.push(session);
  return session;
}

const sessions: { stop(): void }[] = [];

async function within<T>(work: Promise<T>, ms: number, message: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message()));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The evaluator leads its own process group; a stale group is already gone. */
function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: nothing left to stop.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** Killed processes may linger briefly as zombies until their new parent reaps them. */
async function expectGone(pids: number[]) {
  const deadline = Date.now() + 5_000;
  while (pids.some((pid) => alive(pid)) && Date.now() < deadline) await Bun.sleep(50);
  expect(pids.filter((pid) => alive(pid))).toEqual([]);
}

/** The evaluator's PID and its child's, printed by the scripts below. */
function evaluatorPids(output: string): number[] {
  const match = /pids (\d+) (\d+)/u.exec(output);
  if (match === null) throw new Error(`no pids in:\n${output}`);
  return [Number(match[1]), Number(match[2])];
}

const evaluator = `const child = Bun.spawn(["sleep", "30"]);
console.error("pids", process.pid, child.pid);
await Bun.sleep(30_000);
return null;`;

test("bin run keeps the terminal and returns the status of a Ctrl-C; eval kills its whole group on a deadline or Ctrl-C", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("terminal", ["./bins.ts"]);
    const script = (name: string) => join(workspace, name);
    await Bun.write(
      script("trap"),
      `#!/bin/sh
trap 'echo caught; exit 42' INT
[ -t 0 ] && [ -t 1 ] && echo "terminal $$"
echo ready
while :; do sleep 0.1; done
`,
    );
    await Bun.write(script("die"), "#!/bin/sh\necho ready\nexec sleep 30\n");
    await Bun.write(script("pipe"), '#!/bin/sh\nkill -PIPE "$$"\necho survived\n');
    await Bun.spawn(["chmod", "+x", script("trap"), script("die"), script("pipe")]).exited;
    await Bun.write(
      join(workspace, "bins.ts"),
      `export default {name:"terminal-fixture",activate(ctx){
      ctx.bin("trap",{description:"Trap Ctrl-C",exec:{path:${JSON.stringify(script("trap"))}}});
      ctx.bin("die",{description:"Die from Ctrl-C",exec:{path:${JSON.stringify(script("die"))}}});
      ctx.bin("pipe",{description:"Die from SIGPIPE",exec:{path:${JSON.stringify(script("pipe"))}}});
    }};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);

    // The bin replaces the admin process: same PID, same terminal, and Ctrl-C reaches it directly.
    const trapped = terminal(host, ["bin", "run", "--workspace", "terminal", "trap"]);
    await trapped.printed("ready");
    trapped.interrupt();
    const trappedOutput = await trapped.finished();
    expect(trappedOutput).toContain(`terminal ${trapped.child.pid}\n`);
    expect(trappedOutput).toContain("caught");
    expect(trapped.child.exitCode).toBe(42);

    const killed = terminal(host, ["bin", "run", "--workspace", "terminal", "die"]);
    await killed.printed("ready");
    killed.interrupt();
    await killed.finished();
    expect(killed.child.signalCode).toBe("SIGINT");

    // The bin starts with default signal dispositions, although the Bun client ignores SIGPIPE.
    const piped = terminal(host, ["bin", "run", "--workspace", "terminal", "pipe"]);
    expect(await piped.finished()).not.toContain("survived");
    expect(piped.child.signalCode).toBe("SIGPIPE");

    // As Go's os/exec does, the evaluator's PWD names the directory it runs in.
    const located = terminal(host, [
      "lake",
      "eval",
      "--workspace",
      "terminal",
      "--cwd",
      workspace,
      "return [process.cwd(), process.env.PWD];",
    ]);
    const locatedOutput = await located.finished();
    expect(located.child.exitCode).toBe(0);
    const [cwd, pwd] = z
      .tuple([z.string(), z.string()])
      .parse(JSON.parse(locatedOutput.trim().split("\n").at(-1) ?? "null"));
    expect(pwd).toBe(cwd);

    const timedOut = terminal(host, [
      "lake",
      "eval",
      "--workspace",
      "terminal",
      "--timeout",
      "3s",
      evaluator,
    ]);
    await timedOut.printed("pids");
    const timedOutOutput = await timedOut.finished();
    expect(timedOut.child.exitCode).toBe(1);
    expect(timedOutOutput).toContain("eval deadline exceeded");
    await expectGone(evaluatorPids(timedOutOutput));

    // Ctrl-C reaches only the admin process; the evaluator's own group is killed for it.
    const interrupted = terminal(host, [
      "lake",
      "eval",
      "--workspace",
      "terminal",
      "--timeout",
      "30s",
      evaluator,
    ]);
    await interrupted.printed("pids");
    interrupted.interrupt();
    const interruptedOutput = await interrupted.finished();
    expect(interrupted.child.exitCode).toBe(1);
    expect(interruptedOutput).toContain("eval interrupted");
    await expectGone(evaluatorPids(interruptedOutput));
  } finally {
    for (const session of sessions.splice(0)) session.stop();
    await host.close();
  }
}, 120_000);

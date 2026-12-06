import { expect, test } from "bun:test";
import { join } from "node:path";

import { system } from "./fixtures/system.ts";

type Host = Awaited<ReturnType<typeof system>>;

/** An admin command on a pseudo-terminal, typed into like an interactive shell. */
function terminal(host: Host, args: string[]) {
  const decoder = new TextDecoder();
  const ended = Promise.withResolvers<void>();
  const waiters: { text: string; resolve: () => void }[] = [];
  let output = "";
  const child = Bun.spawn([host.adminBin, ...args], {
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
  return {
    child,
    output: () => output.replaceAll("\r\n", "\n"),
    /** Resolves once `text` has been printed; fails the test after `ms`. */
    async printed(text: string, ms = 20_000) {
      if (output.includes(text)) return;
      const seen = Promise.withResolvers<void>();
      waiters.push({ text, resolve: seen.resolve });
      const timer = setTimeout(() => {
        seen.reject(new Error(`timed out waiting for ${JSON.stringify(text)} in:\n${output}`));
      }, ms);
      await seen.promise.finally(() => {
        clearTimeout(timer);
      });
    },
    interrupt() {
      child.terminal?.write("\u0003");
    },
    async finished() {
      try {
        await Promise.all([child.exited, ended.promise]);
        return this.output();
      } finally {
        child.terminal?.close();
      }
    },
  };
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
    await Bun.spawn(["chmod", "+x", script("trap"), script("die")]).exited;
    await Bun.write(
      join(workspace, "bins.ts"),
      `export default {name:"terminal-fixture",activate(ctx){
      ctx.bin("trap",{description:"Trap Ctrl-C",exec:{path:${JSON.stringify(script("trap"))}}});
      ctx.bin("die",{description:"Die from Ctrl-C",exec:{path:${JSON.stringify(script("die"))}}});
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
    await host.close();
  }
}, 90_000);

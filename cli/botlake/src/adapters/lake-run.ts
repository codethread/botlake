import { closeSync } from "node:fs";
import { open } from "node:fs/promises";

import { Effect, FileSystem, Path, Semaphore } from "effect";

import type { Env } from "../domain/lake/member.ts";
import { encodeLaunch } from "../domain/wire/lake.ts";
import type { LeasePort } from "../ports/lease.ts";
import { CommandPath, runtimeScript } from "./filesystem.ts";
import { IoError, io } from "./io.ts";
import { runnerExit } from "./runner-exit.ts";

class LakeAlreadyOwned extends Error {
  readonly _tag = "LakeAlreadyOwned";
}

export const makeLakeRuns = Effect.fn("lakeRun.make")(function* (home: string) {
  const files = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const find = yield* CommandPath;
  const runs = join(home, "lakes");
  const archive = join(home, "lake-crashes");
  const botlakeSocket = join(home, "botlake.sock");
  // Asynchronous rename/list/remove must take turns; otherwise overlapping exits can leave more
  // than three logs or both try to remove the same one.
  const archivePermit = yield* Semaphore.make(1);
  const archiveLog = Effect.fn("lakeRun.archiveLog")(
    function* (generation: string, log: string) {
      yield* files.makeDirectory(archive, { recursive: true, mode: 0o700 });
      const newest = `${Date.now()}-${generation}.log`;
      const path = join(archive, newest);
      yield* files.rename(log, path);
      const names = yield* files.readDirectory(archive);
      const logs = names
        .filter((name) => name !== newest && /^\d+-[0-9a-f]{32}\.log$/u.test(name))
        .toSorted((a, b) => b.localeCompare(a));
      for (const old of logs.slice(2)) {
        yield* files.remove(join(archive, old));
      }
      return path;
    },
    (archiving) => archivePermit.withPermit(archiving),
  );

  return Effect.fn("lakeRun.create")(function* (workspace: string, generation: string) {
    const cwd = yield* files.realPath(join(workspace, ".botlake"));
    const runDir = join(runs, generation);
    const prefix = generation.slice(0, 8);
    const socket = join(home, `l-${prefix}.sock`);
    const lock = join(cwd, "world.db.botlake.lock");
    const log = join(runDir, "runtime.log");
    yield* files.makeDirectory(runs, { recursive: true, mode: 0o700 });
    // The socket name is shorter than the generation. Never unlink another member's socket.
    const reserved = yield* files.lstat(socket).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
    if (reserved || (yield* files.readDirectory(runs)).some((name) => name.startsWith(prefix)))
      return yield* Effect.fail(
        new IoError(new Error(`lake socket name already in use: ${socket}`)),
      );
    yield* files.makeDirectory(runDir, { mode: 0o700 });

    const finish = Effect.fn("lakeRun.finish")(function* (keepLog: boolean) {
      yield* files.remove(socket, { force: true });
      const path = keepLog ? yield* archiveLog(generation, log) : null;
      yield* files.remove(runDir, { recursive: true });
      return path;
    });
    const spawn = Effect.fn("lakeRun.spawn")((
      lease: LeasePort,
      env: Env,
      childEnv: () => Readonly<Record<string, string>>,
    ) => {
      // Keep the child handle through parent descriptor release: a failed close must not
      // orphan an already-spawned runner.
      let child: Bun.Subprocess<"pipe", number, number> | undefined;
      return Effect.gen(function* () {
        const fd = yield* lease.tryAcquire(lock);
        if (fd === null)
          return yield* Effect.fail(
            new LakeAlreadyOwned("lake database is already owned by another supervisor"),
          );
        // Effect FileSystem does not expose an fd for spawn stdio, so use a Node FileHandle.
        const output = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => open(log, "ax", 0o600),
            catch: (cause) => new IoError(cause),
          }),
          (file) => Effect.promise(() => file.close()),
        );
        const supervisorEnv = childEnv();
        const bun = yield* find("bun", supervisorEnv["PATH"]);
        const runner = yield* runtimeScript(files, workspace, "runner");
        return yield* io(() => {
          child = Bun.spawn([bun, runner], {
            cwd,
            stdio: ["pipe", output.fd, output.fd, "socket-fd", fd],
            env: {
              ...supervisorEnv,
              BOTLAKE_LAUNCH: encodeLaunch({ workspace, generation, socket, botlakeSocket, env }),
            },
          });
          return { child, process: runnerExit(child, workspace, generation) };
        });
      }).pipe(
        Effect.scoped,
        Effect.onError(() =>
          Effect.gen(function* () {
            if (child !== undefined) {
              yield* runnerExit(child, workspace, generation).forceAndReap;
              const rawReply = child.stdio[3];
              // fd 3 has not been transferred to a socket yet; it is not a filesystem fd.
              if (typeof rawReply === "number") closeSync(rawReply);
            }
            yield* finish(child !== undefined).pipe(Effect.orDie);
          }),
        ),
      );
    });
    return { generation, socket, lock, spawn, finish };
  });
});

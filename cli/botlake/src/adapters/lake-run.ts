/* oxlint-disable import/max-dependencies -- one runner spawn: run directory, lease, launch codec and Go's lookup. */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import * as Effect from "effect/Effect";

import type { Env } from "../domain/lake/member.ts";
import { runtimeScriptCandidates, runtimeScriptUnavailable } from "../domain/lake/workspace.ts";
import { encodeLaunch } from "../domain/wire/lake.ts";
import type { LeasePort } from "../ports/lease.ts";
import { lookPath } from "./go-path.ts";
import { io } from "./io.ts";
import { runnerExit } from "./runner-exit.ts";

class LakeAlreadyOwned extends Error {
  readonly _tag = "LakeAlreadyOwned";
}

export function createRun(home: string, workspace: string) {
  const cwd = realpathSync(join(workspace, ".botlake"));
  const generation = randomBytes(16).toString("hex");
  const runs = join(home, "lakes");
  const runDir = join(runs, generation);
  const socket = join(home, `l-${generation.slice(0, 8)}.sock`);
  const lock = join(cwd, "world.db.botlake.lock");
  const log = join(runDir, "runtime.log");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  // The socket name is shorter than the generation. Never unlink another member's socket.
  if (
    lstatSync(socket, { throwIfNoEntry: false }) !== undefined ||
    readdirSync(runs).some((name) => name.startsWith(generation.slice(0, 8)))
  )
    throw new Error(`lake socket name already in use: ${socket}`);
  mkdirSync(runDir, { mode: 0o700 });

  function finish(keepLog: boolean): string | null {
    rmSync(socket, { force: true });
    const path = keepLog ? archiveLog(home, generation, log) : null;
    rmSync(runDir, { recursive: true });
    return path;
  }
  function spawn(lease: LeasePort, env: Env, childEnv: () => Readonly<Record<string, string>>) {
    // The process exists before Effect closes the parent log and lease. Keep its handle
    // through that handoff, even if a close fails and the scoped effect cannot return it.
    let child: Bun.Subprocess<"pipe", number, number> | undefined;
    return Effect.gen(function* () {
      const fd = yield* lease.tryAcquire(lock);
      if (fd === null)
        return yield* Effect.fail(
          new LakeAlreadyOwned("lake database is already owned by another supervisor"),
        );
      const output = yield* Effect.acquireRelease(
        io(() => openSync(log, "ax", 0o600)),
        (file) =>
          Effect.sync(() => {
            closeSync(file);
          }),
      );
      return yield* io(() => {
        const supervisorEnv = childEnv();
        // As Go's `exec.Command("bun")` looks it up in the supervisor's PATH.
        const bun = lookPath("bun", supervisorEnv["PATH"]);
        child = Bun.spawn([bun, runner(workspace)], {
          cwd,
          stdio: ["pipe", output, output, "socket-fd", fd],
          env: {
            ...supervisorEnv,
            BOTLAKE_LAUNCH: encodeLaunch({
              workspace,
              generation,
              socket,
              botlakeSocket: join(home, "botlake.sock"),
              env,
            }),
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
            // fd 3 has not been transferred to a socket yet.
            if (typeof rawReply === "number") closeSync(rawReply);
          }
          finish(child !== undefined);
        }),
      ),
    );
  }
  return { generation, socket, lock, spawn, finish };
}

function runner(workspace: string) {
  const file = runtimeScriptCandidates(workspace, "runner").find(
    (candidate) => statSync(candidate, { throwIfNoEntry: false }) !== undefined,
  );
  if (file === undefined) throw new Error(runtimeScriptUnavailable("runner"));
  return file;
}

/** Only archived logs are considered for eviction, never another live run. */
function archiveLog(home: string, generation: string, log: string) {
  const archive = join(home, "lake-crashes");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const files = readdirSync(archive)
    .filter((name) => /^\d+-[0-9a-f]{32}\.log$/u.test(name))
    .toSorted((a, b) => b.localeCompare(a));
  const path = join(archive, `${Date.now()}-${generation}.log`);
  renameSync(log, path);
  for (const old of files.slice(2)) rmSync(join(archive, old));
  return path;
}

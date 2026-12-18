import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

import {
  ActivityMigrationError,
  migrateStoppedActivity,
  type ActivityMigrationCheck,
  type ActivityMigrationResult,
} from "@botlake/extension-agents/activity-migration";
import * as Effect from "effect/Effect";
import { z } from "zod";

const usage = `bun --no-install scripts/activity-migrate.ts --workspace ABS_WORKSPACE --receipt ABS_RECEIPT --botlake ABS_BOTLAKE --backup ABS_NEW_BACKUP

Migrate one verified, source-linked stopped trial fixture. See docs/engdocs/activity-migration-trial.md for the receipt and paired restore. No force or live mode.`;
const pathArg = z.string().refine(isAbsolute, "absolute path required");
const optionsSchema = z.strictObject({
  workspace: pathArg,
  receipt: pathArg,
  botlake: pathArg,
  backup: pathArg,
});
const member = z.object({
  path: pathArg,
  name: z.string(),
  coreVersion: z.string(),
  lakeWireVersion: z.number().int(),
});
const inspect = z.object({
  pid: z.number().int().positive(),
  supervisorBuildId: z.string().min(1),
  addonPath: pathArg,
  memberCount: z.number().int().nonnegative(),
  membersOmitted: z.literal(0),
  members: z.array(
    z.object({
      path: pathArg,
      name: z.string(),
      state: z.string(),
      generation: z.string(),
      pid: z.number().int().positive(),
    }),
  ),
  invocations: z.object({ inFlight: z.literal(0) }),
  custody: z.object({ activeProcesses: z.literal(0), faultedWorkspaces: z.literal(0) }),
});
const hostStatus = z.object({
  pid: z.number().int().positive(),
  home: pathArg,
  supervisorBuildId: z.string().min(1),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const receiptSchema = z.strictObject({
  version: z.literal(1),
  fixture: z.enum(["synthetic", "authorized-legacy-copy"]),
  home: pathArg,
  tmp: pathArg,
  coreSource: pathArg,
  databaseSha256: digest,
  databaseWalSha256: digest.nullable(),
  hostStatus,
  readyInspect: inspect,
  readyStatus: member.extend({ ready: z.literal(true), pid: z.number().int().positive() }),
  lakeInfo: member.extend({ configPath: pathArg, packageJson: pathArg }),
  stopReply: member,
});

export type ActivityMigrationArguments = z.infer<typeof optionsSchema>;

interface StoppedSupervisor {
  /** The matched stopped target must remain absent, with no active or faulted custody. */
  assertStopped: () => void;
  /** Acquire the same nonblocking lease every Botlake lake runner must hold. */
  claim: () => Promise<number>;
}

export async function runStoppedActivityTrial(
  args: ActivityMigrationArguments,
  check?: ActivityMigrationCheck,
): Promise<ActivityMigrationResult> {
  const root = dirname(args.workspace);
  privatePath(root, "directory");
  for (let ancestor = root; ; ancestor = dirname(ancestor)) {
    if (lstatSync(join(ancestor, ".git"), { throwIfNoEntry: false }) !== undefined)
      throw new Error("trial fixture must be outside Git and worktrees");
    if (dirname(ancestor) === ancestor) break;
  }
  if (dirname(args.receipt) !== root || dirname(args.backup) !== root)
    throw new Error("receipt and backup must be in the private trial root");
  privatePath(args.botlake, "file");
  privatePath(args.workspace, "directory");
  privatePath(args.receipt, "file");
  const receipt = receiptSchema.parse(JSON.parse(readFileSync(args.receipt, "utf8")));
  const {
    home,
    tmp,
    hostStatus: host,
    readyInspect: ready,
    readyStatus,
    lakeInfo,
    stopReply,
  } = receipt;
  const directories = [args.workspace, home, host.home, tmp];
  if (
    new Set(directories).size !== directories.length ||
    directories.some((path) => dirname(path) !== root)
  )
    throw new Error(
      "workspace, HOME, BL_HOME and TMPDIR must be distinct private sibling directories",
    );
  for (const path of directories) privatePath(path, "directory");
  const config = join(args.workspace, ".botlake");
  privatePath(config, "directory");
  const prior = ready.members[0];
  if (
    ready.memberCount !== 1 ||
    ready.members.length !== 1 ||
    prior?.state !== "ready" ||
    prior.path !== args.workspace ||
    prior.pid !== readyStatus.pid ||
    host.pid !== ready.pid ||
    host.supervisorBuildId !== ready.supervisorBuildId ||
    [readyStatus, lakeInfo, stopReply].some(
      (entry) =>
        entry.path !== args.workspace ||
        entry.name !== prior.name ||
        entry.coreVersion !== readyStatus.coreVersion ||
        entry.lakeWireVersion !== readyStatus.lakeWireVersion,
    ) ||
    lakeInfo.configPath !== join(config, "lake.ts") ||
    lakeInfo.packageJson !== join(config, "package.json")
  )
    throw new Error(
      "ready/stop receipt does not establish custody and provenance of the exact fixture",
    );
  privatePath(lakeInfo.configPath, "file");
  privatePath(lakeInfo.packageJson, "file");
  const linkedCore = join(config, "node_modules/@botlake/core");
  const core = z
    .object({ name: z.literal("@botlake/core"), version: z.string() })
    .parse(JSON.parse(readFileSync(join(linkedCore, "package.json"), "utf8")));
  if (
    realpathSync(linkedCore) !== receipt.coreSource ||
    realpathSync(join(linkedCore, "src/runtime/runner.ts")) !==
      join(receipt.coreSource, "src/runtime/runner.ts") ||
    core.version !== lakeInfo.coreVersion
  )
    throw new Error("fixture Core or runner does not match the recorded provenance");
  const database = join(config, "world.db");
  const lock = `${database}.botlake.lock`;
  const original = privatePath(database, "file");
  const lease = privatePath(lock, "file");
  const supervisor = supervisorAdapter(args, receipt, lock);
  const revalidate = () => {
    supervisor.assertStopped();
    const current = privatePath(database, "file");
    const currentLease = privatePath(lock, "file");
    // SQLite may create an empty WAL/SHM on opening the stopped file; only WAL frames affect the snapshot.
    if (lstatSync(`${database}-shm`, { throwIfNoEntry: false }) !== undefined)
      privatePath(`${database}-shm`, "file");
    if (
      currentLease.dev !== lease.dev ||
      currentLease.ino !== lease.ino ||
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      sidecarDigest(`${database}-journal`) !== null ||
      sidecarDigest(`${database}-wal`) !== receipt.databaseWalSha256 ||
      sha256(database) !== receipt.databaseSha256
    )
      throw new Error(
        "fixture database or runner lease changed since the stopped snapshot (or has an active journal)",
      );
  };
  revalidate();
  const fd = await supervisor.claim();
  try {
    const claimed = fstatSync(fd);
    if (claimed.dev !== lease.dev || claimed.ino !== lease.ino)
      throw new Error("claimed runner lease does not match the fixture");
    revalidate();
    return await Effect.runPromise(
      migrateStoppedActivity({ database, backup: args.backup, revalidate }, check),
    );
  } finally {
    closeSync(fd);
  }
}

function supervisorAdapter(
  args: ActivityMigrationArguments,
  receipt: z.infer<typeof receiptSchema>,
  lock: string,
): StoppedSupervisor {
  const { home, tmp, hostStatus: host, readyInspect: previous } = receipt;
  const { workspace, botlake } = args;
  const env = {
    HOME: home,
    BL_HOME: host.home,
    TMPDIR: tmp,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    BL_ERROR_FORMAT: "plain",
    NO_COLOR: "1",
  };
  const command = (...argv: string[]) =>
    Bun.spawnSync([botlake, ...argv], {
      env,
      cwd: dirname(workspace),
      timeout: 5_000,
      stdout: "pipe",
      stderr: "pipe",
    });
  const json = (...argv: string[]): unknown => {
    const result = command(...argv);
    if (!result.success)
      throw new Error(`botlake ${argv.join(" ")}: ${result.stderr.toString().trim()}`);
    return JSON.parse(result.stdout.toString());
  };
  const { cli_build_id: controllerBuild } = z
    .object({ cli_build_id: z.string().min(1) })
    .parse(json("--version"));
  if (controllerBuild !== host.supervisorBuildId)
    throw new Error("controller binary build does not match the owned supervisor");
  function assertStopped(): void {
    const seenHost = hostStatus.parse(json("status"));
    const seen = inspect.parse(json("inspect"));
    if (
      seenHost.home !== host.home ||
      seenHost.pid !== host.pid ||
      seen.pid !== host.pid ||
      seenHost.supervisorBuildId !== host.supervisorBuildId ||
      seen.supervisorBuildId !== host.supervisorBuildId ||
      seen.addonPath !== previous.addonPath ||
      seen.memberCount !== 0 ||
      seen.members.length > 0 ||
      z.array(member).parse(json("lake", "list")).length > 0
    )
      throw new Error(
        "private supervisor changed or still has a lake; cannot prove stopped custody",
      );
    const status = command("lake", "status", "--workspace", workspace);
    if (
      status.exitCode !== 1 ||
      status.stdout.length > 0 ||
      status.stderr.toString().trim() !== `error [botlake]: unknown workspace: ${workspace}`
    )
      throw new Error("target lake status did not confirm the known fixture is withdrawn");
  }
  return {
    assertStopped,
    async claim() {
      const addon = realpathSync(previous.addonPath);
      if (
        dirname(dirname(addon)) !== tmp ||
        !/^botlake-native-[0-9a-f]+\.node$/u.test(basename(addon))
      )
        throw new Error(
          "supervisor add-on is not the extracted native add-on in the private trial directory",
        );
      privatePath(dirname(addon), "directory");
      privatePath(addon, "file");
      // The compiled checkout binary extracts this exact add-on. No new lock protocol:
      // cli/botlake/src/adapters/lake-run.ts uses the same native tryLock and lock file.
      const native: { exports: unknown } = { exports: {} };
      process.dlopen(native, addon);
      const { tryLock } = z
        .object({
          tryLock: z.custom<(path: string) => Promise<unknown>>((fn) => typeof fn === "function"),
        })
        .parse(native.exports);
      const fd = z
        .number()
        .int()
        .nonnegative()
        .nullish()
        .parse(await tryLock(lock));
      if (fd === null || fd === undefined)
        throw new Error("fixture runner lease is owned by another process");
      return fd;
    },
  };
}

function privatePath(path: string, kind: "directory" | "file") {
  const stat = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    stat.uid !== process.getuid?.() ||
    (kind === "directory"
      ? !stat.isDirectory() || (stat.mode & 0o077) !== 0
      : !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0)
  )
    throw new Error(`expected an owned private ${kind}: ${path}`);
  return stat;
}

function sidecarDigest(path: string): string | null {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
  return privatePath(path, "file").size === 0 ? null : sha256(path);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

if (import.meta.main) {
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      args: Bun.argv.slice(2),
      options: {
        workspace: { type: "string" },
        receipt: { type: "string" },
        botlake: { type: "string" },
        backup: { type: "string" },
        help: { type: "boolean" },
      },
    });
    const names = tokens.map((token) => (token.kind === "option" ? token.name : token.kind));
    if (new Set(names).size !== names.length) throw new Error("duplicate migration options");
    if (values.help === true) console.log(usage);
    else {
      const { help: _, ...paths } = values;
      console.log(
        JSON.stringify({
          ok: true,
          data: await runStoppedActivityTrial(optionsSchema.parse(paths)),
        }),
      );
    }
  } catch (cause) {
    const code = cause instanceof ActivityMigrationError ? cause.stage : "preflight";
    console.log(
      JSON.stringify({
        ok: false,
        error: { code, message: cause instanceof Error ? cause.message : String(cause) },
      }),
    );
    process.exitCode = 1;
  }
}

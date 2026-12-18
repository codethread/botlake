// Stage a new storage set from a private, standalone SQLite backup. Never open the input for writing.
import { Database } from "bun:sqlite";
import { chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { migrateStoppedActivity } from "@botlake/extension-agents/activity-migration";
import * as Effect from "effect/Effect";
import { z } from "zod";

function standalone(path: string) {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    ["-wal", "-shm", "-journal", ".text", ".botlake.lock"].some(
      (suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }) !== undefined,
    )
  )
    throw new Error("Expected a private, standalone backup without sidecars");
  return stat;
}

function check(database: string) {
  using db = new Database(database, { readonly: true, strict: true });
  z.tuple([z.object({ integrity_check: z.literal("ok") })]).parse(
    db.query("PRAGMA integrity_check").all(),
  );
  return z
    .object({ lake: z.string(), events: z.int() })
    .parse(
      db
        .query(
          "SELECT lake_id AS lake, (SELECT count(*) FROM run_activity_events) AS events FROM lake_metadata WHERE singleton = 1",
        )
        .get(),
    );
}

async function stage(input: string) {
  const root = dirname(input);
  const parent = lstatSync(root);
  if (
    realpathSync(input) !== input ||
    basename(input) === "world.db" ||
    parent.uid !== process.getuid?.() ||
    (parent.mode & 0o077) !== 0
  )
    throw new Error("Supply a canonical backup path in a private directory, outside the lake");
  const original = standalone(input);
  const stageDir = mkdtempSync(join(root, "activity-"));
  const database = join(stageDir, "world.db");
  copyFileSync(input, database, constants.COPYFILE_EXCL);
  chmodSync(database, 0o600);
  const staged = lstatSync(database);
  const revalidate = () => {
    const source = standalone(input);
    const current = lstatSync(database);
    if (
      source.ino !== original.ino ||
      source.dev !== original.dev ||
      source.ctimeMs !== original.ctimeMs ||
      source.size !== original.size ||
      current.ino !== staged.ino ||
      current.dev !== staged.dev ||
      current.nlink !== 1 ||
      realpathSync(database) !== database ||
      lstatSync(database + ".botlake.lock", { throwIfNoEntry: false }) !== undefined
    )
      throw new Error("Backup or isolated staging area changed");
  };
  revalidate();
  const before = check(database);
  const result = await Effect.runPromise(
    migrateStoppedActivity({
      database,
      backup: join(stageDir, "before.db"),
      revalidate,
    }),
  );
  revalidate();
  const after = check(database);
  if (
    before.lake !== result.lakeId ||
    after.lake !== before.lake ||
    before.events !== result.events ||
    after.events !== before.events
  )
    throw new Error("Staged lake ID or event count differs from the backup");
  return result;
}

const [input] = z.tuple([z.string().min(1)]).parse(Bun.argv.slice(2));
console.log(JSON.stringify(await stage(input)));

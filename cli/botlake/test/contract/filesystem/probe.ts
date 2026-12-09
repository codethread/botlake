import assert from "node:assert/strict";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Layer } from "effect";

import { filesystemLayer } from "../../../src/adapters/filesystem.ts";
import { runSupervisor } from "../../../src/entrypoints/start.ts";
import { Lease } from "../../../src/ports/lease.ts";
import { WorkspacePaths } from "../../../src/ports/workspace-paths.ts";
import { TestFailure } from "../../fakes/failure.ts";
import { fixtureApplication } from "./fixture-application.ts";

const home = process.env["BL_HOME"];
assert.ok(home !== undefined);
const [held, mode] = process.argv.slice(2);
assert.ok(held !== undefined);
const stall = Effect.tryPromise({
  try: async () => {
    await writeFile(join(home, "stall-entered"), "");
    // A real pending filesystem call. The FIFO has no writer unless the parent releases us.
    await readFile(join(home, "stall.fifo"));
  },
  catch: (error) => new TestFailure(`stall fixture failed: ${String(error)}`),
});
const lease = Layer.succeed(Lease, {
  tryAcquire: (path) =>
    Effect.acquireRelease(
      mode === "lease" && path === join(held, ".botlake/world.db.botlake.lock")
        ? stall.pipe(Effect.andThen(Effect.fail(new TestFailure("lease fixture released"))))
        : Effect.tryPromise({
            try: () => open(path, "a+"),
            catch: (cause) => new TestFailure(`cannot open test lock: ${String(cause)}`),
          }),
      (file) => Effect.promise(() => file.close()),
    ).pipe(Effect.map((file) => file.fd)),
});
const paths = Layer.effect(
  WorkspacePaths,
  Effect.gen(function* () {
    const { canonical } = yield* WorkspacePaths;
    return {
      canonical: (path: string, cwd: string) =>
        path === held && mode === "path"
          ? stall.pipe(Effect.andThen(canonical(path, cwd)))
          : canonical(path, cwd),
    };
  }),
).pipe(Layer.provide(filesystemLayer));
const { application, listener, logging } = fixtureApplication(home, Layer.merge(lease, paths));
process.exit(
  await Effect.runPromise(
    runSupervisor(home, application, logging).pipe(Effect.provide(Layer.merge(lease, listener))),
  ),
);

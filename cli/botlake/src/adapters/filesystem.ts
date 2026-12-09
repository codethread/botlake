import { access, constants } from "node:fs/promises";

import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Context, Data, Effect, FileSystem, Layer, Path, Result } from "effect";

import { runtimeScriptCandidates, runtimeScriptUnavailable } from "../domain/lake/workspace.ts";
import { WorkspacePaths } from "../ports/workspace-paths.ts";

const CommandPathError = Data.TaggedError("CommandPathError")<{ readonly message: string }>;
const RuntimeScriptUnavailable = Data.TaggedError("RuntimeScriptUnavailable")<{
  readonly message: string;
}>;

/** Bare command lookup against an explicit PATH, never the launch environment by accident. */
export const CommandPath =
  Context.Service<(command: string, search: string | undefined) => Effect.Effect<string, Error>>(
    "botlake/CommandPath",
  );

const commandPathLayer = Layer.effect(
  CommandPath,
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    return Effect.fn("commandPath.find")(function* (command: string, search: string | undefined) {
      const entries = search === undefined || search === "" ? [] : search.split(":");
      for (const entry of entries) {
        // Walk entries as written: normalizing `link/..` before the kernel sees it changes lookup.
        const dir = entry === "" ? "." : entry;
        const candidate = `${dir}${dir.endsWith(paths.sep) ? "" : paths.sep}${command}`;
        const info = yield* Effect.result(files.stat(candidate));
        if (Result.isFailure(info) || info.success.type !== "File") continue;
        // Effect's access checks for existence, read and write, but cannot ask for X_OK.
        const executable = yield* Effect.promise(() =>
          access(candidate, constants.X_OK).then(
            () => true,
            () => false,
          ),
        );
        if (!executable) continue;
        if (!paths.isAbsolute(dir))
          return yield* new CommandPathError({
            message: `${JSON.stringify(command)}: cannot run executable found relative to current directory`,
          });
        return candidate;
      }
      return yield* new CommandPathError({
        message: `${JSON.stringify(command)}: executable file not found in $PATH`,
      });
    });
  }),
);

const canonicalPathsLayer = Layer.effect(
  WorkspacePaths,
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    return {
      canonical: Effect.fn("workspacePaths.canonical")((path: string, cwd: string) =>
        files.realPath(paths.resolve(cwd, path)),
      ),
    };
  }),
);

export const platformFilesLayer = Layer.merge(BunFileSystem.layer, BunPath.layer);
export const filesystemLayer = Layer.merge(commandPathLayer, canonicalPathsLayer).pipe(
  Layer.provideMerge(platformFilesLayer),
);

export const runtimeScript = Effect.fn("runtimeScript.find")(function* (
  files: FileSystem.FileSystem,
  workspace: string,
  entry: "runner" | "eval",
) {
  for (const candidate of runtimeScriptCandidates(workspace, entry)) {
    const exists = yield* files.stat(candidate).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
    if (exists) return candidate;
  }
  return yield* new RuntimeScriptUnavailable({ message: runtimeScriptUnavailable(entry) });
});

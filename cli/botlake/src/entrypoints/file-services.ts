import { Effect, type FileSystem, type Path } from "effect";

import type { CommandPath } from "../adapters/filesystem.ts";
import type { WorkspacePaths } from "../ports/workspace-paths.ts";

type FileServices =
  | typeof CommandPath.Identifier
  | WorkspacePaths
  | FileSystem.FileSystem
  | Path.Path;

/** The CLI's async handlers use the same platform and path services as the supervisor. */
export type RunFileEffect = <A, E>(effect: Effect.Effect<A, E, FileServices>) => Promise<A>;

export const fileEffects = Effect.context<FileServices>().pipe(Effect.map(Effect.runPromiseWith));

import type { Effect } from "effect";
import * as Context from "effect/Context";

/** Resolves a workspace against the given cwd (empty means the supervisor's cwd), with links resolved. */
export class WorkspacePaths extends Context.Service<
  WorkspacePaths,
  { readonly canonical: (path: string, cwd: string) => Effect.Effect<string, Error> }
>()("botlake/WorkspacePaths") {}

import * as Context from "effect/Context";

/** Absolute against the supervisor's directory, with links resolved. May throw a path error. */
export class WorkspacePaths extends Context.Service<
  WorkspacePaths,
  { readonly canonical: (path: string) => string }
>()("botlake/WorkspacePaths") {}

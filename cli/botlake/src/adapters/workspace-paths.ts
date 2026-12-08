import * as Layer from "effect/Layer";

import { WorkspacePaths } from "../ports/workspace-paths.ts";
import { canonical } from "./go-path.ts";

export const canonicalPathsLayer = Layer.succeed(WorkspacePaths, {
  canonical: (path) => canonical(path, process.cwd()),
});

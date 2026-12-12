import { Layer } from "effect";

import { filesystemLayer } from "../../src/adapters/filesystem.ts";
import {
  coreStreamRevocationLayer,
  supervisorIdsLayer,
} from "../../src/adapters/supervisor-runtime.ts";

export const hostAdapters = Layer.mergeAll(
  filesystemLayer,
  supervisorIdsLayer,
  coreStreamRevocationLayer,
);

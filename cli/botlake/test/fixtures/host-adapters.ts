import { Layer } from "effect";

import { filesystemLayer } from "../../src/adapters/filesystem.ts";
import { supervisorIdsLayer } from "../../src/adapters/supervisor-runtime.ts";

export const hostAdapters = Layer.merge(filesystemLayer, supervisorIdsLayer);

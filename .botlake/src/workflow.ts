import { workflows } from "@botlake/extension-workflow";

import { cutoverSmoke } from "./workflows/cutover-smoke.ts";
import { pluginRelease } from "./workflows/plugin-release.ts";
import { runtimeRelease } from "./workflows/runtime-release.ts";

export default workflows({ definitions: [cutoverSmoke, pluginRelease, runtimeRelease] });

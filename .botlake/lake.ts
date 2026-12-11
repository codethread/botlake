import { createLake } from "@botlake/core";
import { work } from "@botlake/extension-ct-config";

import agents from "./src/agents.ts";
import flags from "./src/flags.ts";
import { packageExtensions } from "./src/package-extensions.ts";
import priming from "./src/priming.ts";
import references from "./src/references.ts";
import workAgents from "./src/work-agents.ts";
import workflow from "./src/workflow.ts";

export const lake = createLake({
  name: "botlake",
  extensions: [
    packageExtensions.batteries,
    packageExtensions.identity,
    packageExtensions.diary,
    flags,
    references,
    agents,
    packageExtensions.mail,
    packageExtensions.mailIdentity,
    packageExtensions.mailAgents,
    priming,
    work,
    workAgents,
    packageExtensions.workAutoBot,
    workflow,
    packageExtensions.cron,
    packageExtensions.ui,
  ],
});

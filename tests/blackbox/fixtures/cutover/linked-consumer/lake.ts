import { createLake } from "@botlake/core";
import batteriesExtension from "@botlake/extension-batteries";
import {
  agents,
  flags,
  mail,
  mailAgents,
  mailIdentity,
  priming,
  references,
  ui,
  work,
  workAgents,
} from "@botlake/extension-ct-config";
import identityExtension from "@botlake/extension-identity";

import { leases } from "./lease.ts";

export const lake = createLake({
  name: "linked-consumer",
  extensions: [
    batteriesExtension,
    identityExtension,
    flags,
    references,
    agents,
    priming,
    mail,
    mailIdentity,
    mailAgents,
    ui,
    work,
    workAgents,
    leases,
  ],
});

import batteriesExtension from "@botlake/extension-batteries";
import cronExtension from "@botlake/extension-cron";
import { mail, mailIdentity, ui, work } from "@botlake/extension-ct-config";
import diaryExtension from "@botlake/extension-diary";
import identityExtension from "@botlake/extension-identity";
import { mailAgents } from "@botlake/extension-mail-agents";
import { workAutoBot } from "@botlake/extension-work-auto-bot";

import agents from "./agents.ts";

export const packageExtensions = {
  batteries: batteriesExtension,
  cron: cronExtension,
  diary: diaryExtension,
  identity: identityExtension,
  mail,
  // The preset binds these two to its own agents; this lake selects a local one.
  mailAgents: mailAgents({ agents, mail }),
  mailIdentity,
  ui,
  workAutoBot: workAutoBot({ agents, work }),
};

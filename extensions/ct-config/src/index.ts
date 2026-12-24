import { priming as createPriming } from "@botlake/core";
import {
  agentFlags,
  builtinProviders,
  agentReferenceProjections,
  agents as createAgents,
  type Alias,
} from "@botlake/extension-agents";
import { configureFlags } from "@botlake/extension-flags";
import { mail as createMail } from "@botlake/extension-mail";
import { mailAgents as createMailAgents } from "@botlake/extension-mail-agents";
import { mailIdentity as createMailIdentity } from "@botlake/extension-mail-identity";
import { references as createReferences } from "@botlake/extension-references";
import { ui as createUi } from "@botlake/extension-ui";

import { agentPrimer, roster, rosterFlags } from "./roster.ts";

export { chat } from "./chat.ts";
export { agentPrimer, roster, rosterFlags } from "./roster.ts";

export const flags = configureFlags([
  [agentFlags.codex, true],
  [agentFlags.pi, true],
  [agentFlags.claude, true],
  [rosterFlags.deepseek, true],
  [rosterFlags.fable, true],
]);

export const references = createReferences({
  projections: agentReferenceProjections,
});

export const mail = createMail({
  idleWake: { byProvider: { codex: 12 * 60 * 60, claude: 60 * 60 } },
});

export const agents = configureAgents();

export const mailIdentity = createMailIdentity();

export const mailAgents = createMailAgents({ agents, mail });

export const priming = createPriming({
  agent: agentPrimer,
});

export const ui = createUi();

export function configureAgents(
  aliases: Record<string, Alias> = {},
): ReturnType<typeof createAgents> {
  return createAgents({
    providers: [
      // Unattended runs cannot review hook trust for globally installed plugins.
      builtinProviders.codex({
        command: ["co", "--dangerously-bypass-hook-trust"],
        flag: agentFlags.codex,
      }),
      builtinProviders.pi({ bin: "piw", flag: agentFlags.pi }),
      builtinProviders.claude({ bin: "cl", flag: agentFlags.claude }),
    ],
    ...roster,
    references,
    aliases: { ...roster.aliases, ...aliases },
  });
}

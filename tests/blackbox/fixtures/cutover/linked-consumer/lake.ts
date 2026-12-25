import { createLake, defineOp, type Extension } from "@botlake/core";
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
} from "@botlake/extension-ct-config";
import identityExtension from "@botlake/extension-identity";
import { z } from "zod";

import { leases } from "./lease.ts";

const wake: Extension = {
  name: "cutover-wake",
  activate(ctx) {
    ctx.scheduler.register("cutover/wake", () => {});
    ctx.register(
      defineOp({
        name: "cutover-wake",
        input: z.object({}),
        output: z.object({ generation: z.string() }),
        handler() {
          const generation = ctx.scheduler.schedule(
            "cutover/wake",
            ctx.clock.now() + 300_000,
            "cutover/wake",
          );
          return { generation };
        },
      }),
    );
  },
};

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
    wake,
    leases,
  ],
});

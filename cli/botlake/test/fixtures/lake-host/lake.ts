import { writeFileSync } from "node:fs";

import { createLake } from "@botlake/core";

export const lake = createLake({
  name: "lake_host_contract",
  extensions: [
    {
      name: "exit-witness",
      activate(ctx) {
        // Bound a failed orphan test without signalling a possibly recycled orphan PID.
        const watchdog = setTimeout(() => process.exit(96), 15_000).unref();
        ctx.resource({
          start() {
            const marker = ctx.env.lake["LAKE_HOST_CONTRACT_VALUE"];
            if (marker === undefined) throw new Error("missing captured lake environment");
            writeFileSync("started", marker);
          },
          stop() {
            writeFileSync("stopped", "resource stopped\n");
            clearTimeout(watchdog);
          },
        });
      },
    },
  ],
});

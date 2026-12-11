import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { runtimeExtension } from "@botlake/core";

export function record(workspace: string, action: string): void {
  appendFileSync(join(workspace, "activations.log"), `${action}\n`);
}

export default runtimeExtension({
  name: "legacy-provider",
  source: import.meta.url,
  requires: ["identity"],
  activate(ctx) {
    record(ctx.workspace, "provider:activate");
    ctx.resource({
      start() {
        record(ctx.workspace, "provider:start");
      },
      quiesce() {
        record(ctx.workspace, "provider:revoke");
      },
      stop() {
        record(ctx.workspace, "provider:stop");
      },
    });
    return { workspace: ctx.workspace };
  },
});

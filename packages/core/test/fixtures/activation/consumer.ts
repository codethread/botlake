import { basename } from "node:path";

import { Fault, type Extension } from "@botlake/core";

import provider, { record } from "./legacy.ts";

export default {
  name: "legacy-consumer",
  requires: ["native-registrar"],
  activate(ctx) {
    const { workspace } = provider.instance(ctx);
    record(workspace, "consumer:activate");
    ctx.resource({
      start() {
        record(workspace, "consumer:start");
        if (basename(workspace) === "fails") throw new Fault("fixture", "fixture start failed");
      },
      quiesce() {
        record(workspace, "consumer:revoke");
      },
      stop() {
        record(workspace, "consumer:stop");
      },
    });
  },
} satisfies Extension;

import { defineEvent } from "@botlake/core";
import { z } from "zod";

export const legacyAnnounced = defineEvent({
  name: "probe.legacy-announced",
  phase: "afterCommit",
  schema: z.string(),
});

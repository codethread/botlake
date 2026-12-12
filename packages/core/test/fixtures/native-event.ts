import { defineEvent, type NativeEventDefinition } from "@botlake/core";
import * as Schema from "effect/Schema";

export const announced: NativeEventDefinition<typeof Schema.String, "afterCommit"> = defineEvent({
  name: "probe.announced",
  phase: "afterCommit",
  schema: Schema.String,
});

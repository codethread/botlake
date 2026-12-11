import { schemas } from "@botlake/core";
import * as Schema from "effect/Schema";

const strict = { onExcessProperty: "error" } as const;
const request = Schema.Struct({
  where: Schema.optional(schemas.predicate),
  write: Schema.optional(schemas.batch),
});
const response = Schema.Struct({ ...schemas.node.fields, selected: Schema.Boolean });

export const native = {
  request: Schema.decodeUnknownSync(request, strict),
  response: Schema.decodeUnknownSync(response, strict),
  encodeRequest: Schema.encodeSync(request, strict),
};

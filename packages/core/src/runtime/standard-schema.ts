import type { StandardSchemaV1 } from "@standard-schema/spec";

import { Fault } from "../core/json.ts";

export function standardSchemaFault(
  phase: "input" | "output",
  issues: readonly StandardSchemaV1.Issue[],
): Fault {
  return new Fault(
    "validation",
    `${phase} schema validation failed`,
    issues.map((issue) => ({
      message: issue.message,
      ...(issue.path === undefined
        ? {}
        : {
            path: issue.path.map((segment) => {
              const key = typeof segment === "object" ? segment.key : segment;
              return typeof key === "symbol" ? String(key) : key;
            }),
          }),
    })),
  );
}

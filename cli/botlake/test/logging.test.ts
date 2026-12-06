import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { jsonLines, withLogContext } from "../src/application/logging.ts";
import { NotImplemented, toWireError } from "../src/domain/errors.ts";

test("logs are one JSON object per line carrying the correlation fields and cause", async () => {
  const lines: string[] = [];
  const failure = new NotImplemented({ message: "not yet" });
  await Effect.runPromise(
    Effect.fail(failure).pipe(
      Effect.tapCause((cause) => Effect.logError("relay failed", cause)),
      withLogContext({ member: "/w", generation: "2", request_id: "r", invocation_id: "i" }),
      Effect.ignore,
      Effect.provide(
        Logger.layer([
          jsonLines((line) => {
            lines.push(line);
          }),
        ]),
      ),
    ),
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]?.endsWith("}\n")).toBe(true);
  const entry: unknown = JSON.parse(lines[0] ?? "");
  expect(entry).toMatchObject({
    level: "ERROR",
    message: "relay failed",
    member: "/w",
    generation: "2",
    request_id: "r",
    invocation_id: "i",
  });
  expect(lines[0]).toContain("NotImplemented: not yet");
});

test("a supervisor error becomes Go's wire error frame", () => {
  expect(toWireError(new NotImplemented({ message: "not yet" }))).toEqual({
    type: "error",
    code: "botlake",
    message: "not yet",
  });
});

import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";

import { harness, run } from "../supervisor-harness.ts";

test("inspect reports the full member count but samples only 64 members", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* harness;
      for (let i = 0; i < 65; i++) yield* h.start(`/w/lake${i}`);
      const snapshot = (yield* h.call({ operation: "inspect" }).finished)[0];
      expect(snapshot).toMatchObject({ ok: true, result: { memberCount: 65, membersOmitted: 1 } });
      expect(JSON.stringify(snapshot).match(/"state":"ready"/gu)).toHaveLength(64);
    }),
  ));

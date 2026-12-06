/** Lake wire codecs, and the relay frames Go writes, against bytes captured from Go. */
import { describe, expect, test } from "bun:test";

import * as Schema from "effect/Schema";

import { encodeActivate, encodeDrain, encodeLaunch } from "../../src/domain/wire/lake.ts";
import lifecycleCodec from "../vectors/lifecycle/codec.json";
import lifecycleGo from "../vectors/lifecycle/go.json";
import { rebuild } from "./rebuild.ts";
import { text } from "./support.ts";

const Launch = Schema.fromJsonString(
  Schema.Struct({
    workspace: Schema.String,
    generation: Schema.String,
    socket: Schema.String,
    botlakeSocket: Schema.String,
    env: Schema.Unknown,
  }),
);
const Control = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      v: Schema.Literal(1),
      kind: Schema.Literal("activate"),
      generation: Schema.String,
    }),
    Schema.Struct({
      v: Schema.Literal(1),
      kind: Schema.Literal("drain"),
      generation: Schema.String,
      reason: Schema.Literals(["stop", "restart"]),
      finish_ms: Schema.Number,
    }),
  ]),
);

/** Every `frames` array in a lifecycle observation, however deeply nested. */
function frames(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item: unknown) => frames(item));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]: [string, unknown]) =>
    key === "frames" ? Schema.decodeUnknownSync(Schema.Array(Schema.String))(item) : frames(item),
  );
}

describe("lake wire against Go", () => {
  test("launch values", () => {
    for (const { env, value } of lifecycleCodec.launches) {
      const launch = Schema.decodeUnknownSync(Launch)(value);
      expect(encodeLaunch({ ...launch, env })).toBe(value);
      // Go writes a nil map, from a request without env, as null.
      expect(encodeLaunch({ ...launch, env: null })).toContain(',"env":null,');
    }
  });

  test("control lines", () => {
    for (const line of lifecycleCodec.controls) {
      const control = Schema.decodeUnknownSync(Control)(line);
      const encoded =
        control.kind === "activate"
          ? encodeActivate(control.generation)
          : encodeDrain(control.generation, control.reason, control.finish_ms);
      expect(text(encoded)).toBe(line);
    }
  });

  test("every relay and lifecycle frame Go wrote rebuilds byte for byte", () => {
    const all = lifecycleGo.flatMap(({ observation }) => frames(observation));
    expect(all.length).toBeGreaterThan(30);
    for (const line of all) expect(rebuild(line)).toBe(line);
  });
});

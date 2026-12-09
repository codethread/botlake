import { expect, test } from "bun:test";

import { encodeActivate, encodeDrain, encodeLaunch } from "../../src/domain/wire/lake.ts";
import { controls, launch } from "../vectors/lifecycle/codec.json";
import { expectProtocol } from "./protocol.ts";
import { text } from "./support.ts";

test("launch matches the released runner's shape, with an empty object for no overrides", () => {
  expectProtocol(encodeLaunch(launch), JSON.stringify(launch));
  expectProtocol(encodeLaunch({ ...launch, env: null }), JSON.stringify({ ...launch, env: {} }));
});

test("activate and drain use lake wire version 1 and one line each", () => {
  const lines = [
    encodeActivate(launch.generation),
    encodeDrain(launch.generation, "restart", 5000),
    encodeDrain("generation-2", "stop", 5000),
  ].map((line) => text(line));
  expect(lines.every((line) => line.endsWith("\n"))).toBe(true);
  expectProtocol(
    lines,
    controls.map((control) => JSON.stringify(control)),
  );
});

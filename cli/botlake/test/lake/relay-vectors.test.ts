/**
 * Replays the Go supervisor's captured relay vectors through the translator. Lake inputs are
 * rebuilt from the synthetic runner in `scripts/parity/lifecycle-runner.ts` that produced them and
 * read through the real framer. Frames match Go byte for byte, except forwarded values the
 * divergence list compares as JSON tokens.
 */
import { describe, expect, test } from "bun:test";

import divergences from "../../parity/divergences.json";
import { notAdmitted, openRelay, relay, type RelayInput } from "../../src/domain/lake/relay.ts";
import { invokeFrameLimit, lineFramer } from "../../src/domain/wire/framer.ts";
import { frames, observation } from "./go-vectors.ts";
import { bytes, text } from "./support.ts";

// -- Lake inputs, as the synthetic runner writes them --

const id = "invocation";
const lakeFrame = (kind: string, rest = "") =>
  `{"kind":${JSON.stringify(kind)},"invocation_id":${JSON.stringify(id)}${rest}}\n`;
const open = lakeFrame("stream");
const item = lakeFrame(
  "item",
  ',"value":{"emoji":"😀",' +
    String.raw`"pid":9007199254740993,"handle":"process-00000000000000000000000000000001","escaped":"\u0061 \\\"", "raw":[1e2, -0, 9007199254740993]}`,
);
const end = lakeFrame("end");
const error = lakeFrame(
  "error",
  `,"error":{"type":"error", "code":"fixture", "message":"fixture <&> error", "details":{"raw":[1e2, -0, 9007199254740993]}}`,
);
const drained = lakeFrame(
  "error",
  ',"error":{"type":"error","code":"drained","message":"runner drain","details":null}',
);

/** Each relay case's response body. */
const bodies: Readonly<Record<string, string>> = {
  "unary-result": lakeFrame(
    "result",
    `,"content_type":"application/json","value":{"markup":"<&>", "raw":[1e2, -0, 9007199254740993]}`,
  ).slice(0, -1),
  stream: open + item.replace("\n", "\r\n") + lakeFrame("item", ',"value":null') + end,
  "lake-error-before-opener": error,
  "lake-error-after-opener": open + item + error,
  "relay-unknown-field": open + item + lakeFrame("end", ',"surplus":true'),
  "relay-trailing-value": `${open}${end.trimEnd()} {}\n`,
  "relay-wrong-id": open + end.replace(JSON.stringify(id), '"mismatch"'),
  "relay-no-opener": item,
  "relay-duplicate-opener": open + open,
  "relay-omitted-item": open + lakeFrame("item"),
  "invocation-payload": lakeFrame("result", ',"value":null'),
};

/** Frames the translator writes for one response, read through the real framer. */
function translate(
  requestId: string,
  inputs: readonly (string | RelayInput)[],
  workspace = "@parity:root/relay",
): string[] {
  let state = openRelay({ requestId, invocationId: id, workspace });
  const framer = lineFramer(invokeFrameLimit);
  const out: string[] = [];
  const send = (input: RelayInput) => {
    const step = relay(state, input);
    state = step.state;
    out.push(...step.frames.map((written) => text(written)));
  };
  for (const input of inputs) {
    if (typeof input !== "string") {
      send(input);
      continue;
    }
    for (const line of framer.push(bytes(input)).lines) send({ type: "frame", line });
  }
  for (const line of framer.end().lines) send({ type: "frame", line });
  send({ type: "end", error: undefined });
  return out;
}

// -- Comparison under the divergence list --

/** The parity tool's lexical tokens, with strings unescaped and whitespace dropped. */
function tokens(json: string): string[] {
  return [
    ...json.matchAll(
      /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\]:,]/gu,
    ),
  ].map(([token]) => (token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : token));
}

function tokenCompared(name: string, index: number): boolean {
  return divergences.some(
    (rule) =>
      rule.case === `lifecycle/${name}` &&
      rule.field === `/frames/${index}` &&
      rule.compare === "json-tokens",
  );
}

function expectFrames(name: string, actual: readonly string[], expected: readonly string[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((go, index) => {
    if (tokenCompared(name, index)) expect(tokens(actual[index] ?? "")).toEqual(tokens(go));
    else expect(actual[index]).toBe(go);
  });
}

describe("relay vectors", () => {
  test.each(Object.keys(bodies))("%s", (name) => {
    expectFrames(name, translate(name, [bodies[name] ?? ""]), frames(observation(name)));
  });

  test("non-200-reply", () => {
    expectFrames(
      "non-200-reply",
      translate("non-200-reply", [
        { type: "rejected", message: "lake rejected invocation: fixture rejected" },
      ]),
      frames(observation("non-200-reply")),
    );
  });

  test("lake-death-mid-stream", () => {
    const written = translate("lake-death-mid-stream", [
      open + item,
      { type: "end", error: "ECONNRESET" },
    ]);
    expectFrames("lake-death-mid-stream", written, frames(observation("lake-death-mid-stream")));
  });

  describe.each(["stop", "restart"] as const)("%s-drain", (reason) => {
    const name = `${reason}-drain`;
    const recorded = observation(name);
    const workspace = `@parity:root/${name}`;
    const draining: RelayInput = { type: "drain", reason };

    test("a new request is not admitted", () => {
      expect([text(notAdmitted(workspace, reason))]).toEqual(frames(recorded["notAdmitted"]));
    });
    test("a held unary call is uncertain", () => {
      const written = translate("held-unary", [draining, drained], workspace);
      expect(written).toEqual(frames(recorded["uncertain"]));
    });
    test("a unary call may complete during the drain", () => {
      const written = translate(
        "complete-during-drain",
        [draining, lakeFrame("result", ',"value":"finished while draining"')],
        workspace,
      );
      expect(written).toEqual(frames(recorded["completed"]));
    });
    test("a held stream is interrupted after its items", () => {
      const written = translate("held-stream", [open + item, draining, drained], workspace);
      expect(written).toEqual(frames(recorded["interruptedStream"]));
    });
    test("an opener during the drain precedes the terminal", () => {
      const written = translate("late-opener", [draining, open, drained], workspace);
      expect(written).toEqual(frames(recorded["openerDuringDrain"]));
    });
  });
});

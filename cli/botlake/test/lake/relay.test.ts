/** The relay translator against each frame-ordering case a lake can produce. */
import { describe, expect, test } from "bun:test";

import {
  notAdmitted,
  openRelay,
  relay,
  type RelayInput,
  type RelayState,
} from "../../src/domain/lake/relay.ts";
import { expectProtocol } from "../wire/protocol.ts";
import { bytes, text } from "./support.ts";

const id = "inv-1";
const workspace = "/lakes/alpha";
const frame = (kind: string, rest = "", invocationId = id): RelayInput => ({
  type: "frame",
  line: bytes(
    `{"kind":${JSON.stringify(kind)},"invocation_id":${JSON.stringify(invocationId)}${rest}}`,
  ),
});
const open = frame("stream");
const item = (value: string) => frame("item", `,"value":${value}`);
const end = frame("end");
const lakeError = frame("error", ',"error":{"code":"fixture","message":"m","n":9007199254740993}');
const drained = frame(
  "error",
  ',"error":{"type":"error","code":"drained","message":"runner drain"}',
);
const drain = (reason: "stop" | "restart" = "stop"): RelayInput => ({ type: "drain", reason });
const eof: RelayInput = { type: "end", error: undefined };

function run(inputs: readonly RelayInput[]): {
  frames: string[];
  anomaly: string | undefined;
  state: RelayState;
} {
  let state = openRelay({ requestId: "R", invocationId: id, workspace });
  const frames: string[] = [];
  let anomaly: string | undefined;
  for (const input of inputs) {
    const step = relay(state, input);
    state = step.state;
    frames.push(...step.frames.map((written) => text(written)));
    anomaly ??= step.anomaly;
  }
  return { frames, anomaly, state };
}

const opener = '{"protocol_version":1,"request_id":"R","stream":true}\n';
const lifecycle = (reason: "stop" | "restart", delivery: string) =>
  reason === "stop"
    ? `{"code":"lake-stopping","details":{"delivery":"${delivery}","workspace":"${workspace}"},"message":"Lake is stopping","type":"error"}`
    : `{"code":"lake-restarting","details":{"delivery":"${delivery}","workspace":"${workspace}"},"message":"Lake is restarting","type":"error"}`;
const uncertainUnary = (reason: "stop" | "restart" = "stop") =>
  `{"error":${lifecycle(reason, "uncertain")},"ok":false}\n`;
const uncertainTerminal = (reason: "stop" | "restart" = "stop") =>
  `{"done":true,"error":${lifecycle(reason, "uncertain")},"protocol_version":1,"request_id":"R","success":false}\n`;

describe("frame-ordering table", () => {
  test("unary result: the value as received", () => {
    const { frames, state } = run([
      frame("result", ',"content_type":"text/plain","value":[1e2,-0]'),
      eof,
    ]);
    expectProtocol(frames, ['{"content_type":"text/plain","ok":true,"result":[1e2,-0]}\n']);
    expect(state.phase).toBe("done");
  });

  test("unary result without a value is null", () => {
    expectProtocol(run([frame("result")]).frames, [
      '{"content_type":"","ok":true,"result":null}\n',
    ]);
  });

  test("stream success: opener, raw items, one success terminal", () => {
    const { frames } = run([open, item("9007199254740993"), item("null"), end, item("1")]);
    expectProtocol(frames, [
      opener,
      "9007199254740993\n",
      "null\n",
      '{"done":true,"protocol_version":1,"request_id":"R","result":null,"success":true}\n',
    ]);
  });

  test("ordinary lake error before the opener", () => {
    expectProtocol(run([lakeError]).frames, [
      '{"error":{"code":"fixture","message":"m","n":9007199254740993},"ok":false}\n',
    ]);
  });

  test("ordinary lake error after the opener", () => {
    expectProtocol(run([open, item("1"), lakeError]).frames, [
      opener,
      "1\n",
      '{"done":true,"error":{"code":"fixture","message":"m","n":9007199254740993},"protocol_version":1,"request_id":"R","success":false}\n',
    ]);
  });

  test("a new request refused by a draining member is not admitted", () => {
    expectProtocol(
      text(notAdmitted(workspace, "restart")),
      `{"ok":false,"error":${lifecycle("restart", "not-admitted")}}\n`,
    );
  });

  test.each(["stop", "restart"] as const)("admitted unary interrupted by a %s drain", (reason) => {
    expectProtocol(run([drain(reason), drained]).frames, [uncertainUnary(reason)]);
  });

  test("an admitted unary call may still finish during a drain", () => {
    expectProtocol(run([drain(), frame("result", ',"value":"done"')]).frames, [
      '{"content_type":"","ok":true,"result":"done"}\n',
    ]);
  });

  test("admitted stream interrupted by a drain: opener, items, then the terminal", () => {
    const { frames, state } = run([open, item("1"), drain("restart"), item("2"), end]);
    expectProtocol(frames, [opener, "1\n", uncertainTerminal("restart")]);
    expect(state.phase).toBe("done");
  });

  test("an opener that arrives after the drain is still written before the terminal", () => {
    expectProtocol(run([drain(), open]).frames, [opener]);
    expectProtocol(run([drain(), open, drained]).frames, [opener, uncertainTerminal()]);
  });

  test("upstream loss without a drain fabricates no terminal", () => {
    const loss = run([open, item("1"), { type: "end", error: "ECONNRESET" }]);
    expectProtocol(loss.frames, [opener, "1\n"]);
    expect(loss.anomaly).toBe("ECONNRESET");
    const early = run([eof]);
    expectProtocol(early.frames, []);
    expect(early.anomaly).toBe("response ended without a terminal frame");
  });

  test("upstream loss during a drain is uncertain", () => {
    expectProtocol(run([drain(), eof]).frames, [uncertainUnary()]);
  });

  test("the invocation ID is checked on every frame", () => {
    const wrongFirst = run([frame("result", "", "other")]);
    expect(wrongFirst).toMatchObject({
      frames: [],
      anomaly: "lake returned a mismatched invocation ID",
    });
    const wrongLater = run([open, frame("item", ',"value":1', "other"), end]);
    expect(wrongLater.frames).toEqual([opener]);
    expect(wrongLater.anomaly).toBe("lake returned a mismatched invocation ID");
  });

  test("only the exact and unambiguous code member signals a drain", () => {
    for (const error of [
      '{"Code":"drained"}',
      '{"code":"drained","code":null}',
      '{"code":1,"CODE":"drained"}',
    ]) {
      const written = run([drain(), frame("error", `,"error":${error}`)]).frames;
      expectProtocol(written, [`{"error":${error},"ok":false}\n`]);
      expect(written[0]).toContain(error);
    }
    expectProtocol(run([drain(), drained]).frames, [uncertainUnary()]);
  });

  test("the runner's drained error without a drain is a protocol violation", () => {
    expect(run([drained])).toMatchObject({
      frames: [],
      anomaly: "lake reported drain without a lifecycle transition",
    });
  });

  test.each<[string, RelayInput[], string[], string]>([
    ["duplicate opener", [open, open], [opener], "lake returned a duplicate stream opener"],
    ["item before opener", [item("1")], [], "lake returned an item outside a stream"],
    [
      "item without value",
      [open, frame("item")],
      [opener],
      "lake returned an item outside a stream",
    ],
    ["end before opener", [end], [], "lake ended a stream before opening it"],
    ["error without value", [frame("error")], [], "lake returned an empty error"],
    [
      "result inside a stream",
      [open, frame("result")],
      [opener],
      "lake returned a result inside a stream",
    ],
    ["unknown kind", [frame("ping")], [], 'lake returned unknown invocation frame "ping"'],
    ["unknown member", [open, frame("end", ',"surplus":true')], [opener], "surplus"],
  ])("protocol violation: %s ends with no terminal", (_, inputs, frames, anomaly) => {
    const received = run(inputs);
    expectProtocol(received.frames, frames);
    expect(received.anomaly).toContain(anomaly);
  });

  test("at most one terminal: nothing is written after the relay is done", () => {
    expect(run([lakeError, lakeError, drain(), open, eof]).frames).toHaveLength(1);
  });

  test("a request that fails before headers", () => {
    expectProtocol(run([{ type: "unavailable", message: "connect ENOENT" }]).frames, [
      '{"ok":false,"error":{"code":"botlake","message":"response ended; request delivery uncertain and was not replayed: connect ENOENT","type":"error"}}\n',
    ]);
    expectProtocol(run([drain(), { type: "unavailable", message: "connect ENOENT" }]).frames, [
      `{"ok":false,"error":${lifecycle("stop", "uncertain")}}\n`,
    ]);
  });

  test("a non-200 reply", () => {
    expectProtocol(
      run([{ type: "rejected", message: "lake rejected invocation: fixture rejected" }]).frames,
      [
        '{"ok":false,"error":{"code":"botlake","message":"response ended; request delivery uncertain and was not replayed: lake rejected invocation: fixture rejected","type":"error"}}\n',
      ],
    );
  });
});

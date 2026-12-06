/** The relay translator against each row of the socket spike's frame-ordering table. */
import { describe, expect, test } from "bun:test";

import {
  notAdmitted,
  openRelay,
  relay,
  type RelayInput,
  type RelayState,
} from "../../src/domain/lake/relay.ts";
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
    expect(frames).toEqual(['{"content_type":"text/plain","ok":true,"result":[1e2,-0]}\n']);
    expect(state.phase).toBe("done");
  });

  test("unary result without a value is null", () => {
    expect(run([frame("result")]).frames).toEqual([
      '{"content_type":"","ok":true,"result":null}\n',
    ]);
  });

  test("stream success: opener, raw items, one success terminal", () => {
    const { frames } = run([open, item("9007199254740993"), item("null"), end, item("1")]);
    expect(frames).toEqual([
      opener,
      "9007199254740993\n",
      "null\n",
      '{"done":true,"protocol_version":1,"request_id":"R","result":null,"success":true}\n',
    ]);
  });

  test("ordinary lake error before the opener", () => {
    expect(run([lakeError]).frames).toEqual([
      '{"error":{"code":"fixture","message":"m","n":9007199254740993},"ok":false}\n',
    ]);
  });

  test("ordinary lake error after the opener", () => {
    expect(run([open, item("1"), lakeError]).frames).toEqual([
      opener,
      "1\n",
      '{"done":true,"error":{"code":"fixture","message":"m","n":9007199254740993},"protocol_version":1,"request_id":"R","success":false}\n',
    ]);
  });

  test("a new request refused by a draining member is not admitted", () => {
    expect(text(notAdmitted(workspace, "restart"))).toBe(
      `{"ok":false,"error":${lifecycle("restart", "not-admitted")}}\n`,
    );
  });

  test.each(["stop", "restart"] as const)("admitted unary interrupted by a %s drain", (reason) => {
    expect(run([drain(reason), drained]).frames).toEqual([uncertainUnary(reason)]);
  });

  test("an admitted unary call may still finish during a drain", () => {
    expect(run([drain(), frame("result", ',"value":"done"')]).frames).toEqual([
      '{"content_type":"","ok":true,"result":"done"}\n',
    ]);
  });

  test("admitted stream interrupted by a drain: opener, items, then the terminal", () => {
    const { frames, state } = run([open, item("1"), drain("restart"), item("2"), end]);
    expect(frames).toEqual([opener, "1\n", uncertainTerminal("restart")]);
    expect(state.phase).toBe("done");
  });

  test("an opener that arrives after the drain is still written before the terminal", () => {
    expect(run([drain(), open]).frames).toEqual([opener, uncertainTerminal()]);
  });

  test("upstream loss without a drain fabricates no terminal", () => {
    const loss = run([open, item("1"), { type: "end", error: "ECONNRESET" }]);
    expect(loss.frames).toEqual([opener, "1\n"]);
    expect(loss.anomaly).toBe("ECONNRESET");
    const early = run([eof]);
    expect(early.frames).toEqual([]);
    expect(early.anomaly).toBe("response ended without a terminal frame");
  });

  test("upstream loss during a drain is uncertain", () => {
    expect(run([drain(), eof]).frames).toEqual([uncertainUnary()]);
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

  test("the drained code is read as Go reads it: any case, last string wins", () => {
    for (const error of [
      '{"Code":"drained"}',
      '{"code":"drained","code":null}',
      '{"code":1,"CODE":"drained"}',
    ])
      expect(run([drain(), frame("error", `,"error":${error}`)]).frames).toEqual([
        uncertainUnary(),
      ]);
    expect(run([frame("error", ',"error":{"code":"drained","code":"other"}')]).frames).toEqual([
      '{"error":{"code":"drained","code":"other"},"ok":false}\n',
    ]);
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
    [
      "unknown member",
      [open, frame("end", ',"surplus":true')],
      [opener],
      'json: unknown field "surplus"',
    ],
  ])("protocol violation: %s ends with no terminal", (_, inputs, frames, anomaly) => {
    expect(run(inputs)).toMatchObject({ frames, anomaly });
  });

  test("at most one terminal: nothing is written after the relay is done", () => {
    expect(run([lakeError, lakeError, drain(), open, eof]).frames).toHaveLength(1);
  });

  test("a request that fails before headers", () => {
    expect(run([{ type: "unavailable", message: "connect ENOENT" }]).frames).toEqual([
      '{"ok":false,"error":{"code":"botlake","message":"response ended; request delivery uncertain and was not replayed: connect ENOENT","type":"error"}}\n',
    ]);
    expect(run([drain(), { type: "unavailable", message: "connect ENOENT" }]).frames).toEqual([
      `{"ok":false,"error":${lifecycle("stop", "uncertain")}}\n`,
    ]);
  });

  test("a non-200 reply", () => {
    expect(
      run([{ type: "rejected", message: "lake rejected invocation: fixture rejected" }]).frames,
    ).toEqual([
      '{"ok":false,"error":{"code":"botlake","message":"response ended; request delivery uncertain and was not replayed: lake rejected invocation: fixture rejected","type":"error"}}\n',
    ]);
  });
});

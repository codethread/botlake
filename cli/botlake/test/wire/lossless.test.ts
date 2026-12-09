import { expect, test } from "bun:test";

import * as Result from "effect/Result";

import { openRelay, relay } from "../../src/domain/lake/relay.ts";
import { decodeRequest, decodeUnary } from "../../src/domain/wire/client.ts";
import { buildInvocation, readInvokePayload } from "../../src/domain/wire/invocation.ts";
import { scan, slice } from "../../src/domain/wire/raw-json.ts";
import { bytes, lossless } from "./support.ts";

function member(frame: Uint8Array, name: string): Uint8Array | undefined {
  const scanned = Result.getOrThrow(scan(frame));
  const entry = scanned.members?.find((field) => field.name === name);
  return entry === undefined ? undefined : slice(frame, entry.value);
}

function incoming(kind: string, members = "") {
  return {
    type: "frame" as const,
    line: bytes(`{"kind":"${kind}","invocation_id":"i"${members}}`),
  };
}

const initial = openRelay({ requestId: "r", invocationId: "i", workspace: "/w" });

function onlyFrame(step: ReturnType<typeof relay>): Uint8Array {
  const line = step.frames.at(0);
  if (line === undefined || step.frames.length !== 1) throw new Error("expected one frame");
  return line;
}

test("invoke fields reach the lake byte for byte, except for the supervisor's injected fields", () => {
  const line = bytes(
    `{"protocol_version":1,"request_id":"r","operation":"invoke","payload":{"input":${lossless}}}`,
  );
  const request = Result.getOrThrow(decodeRequest(line));
  const payload = Result.getOrThrow(readInvokePayload(request.payload));
  const posted = buildInvocation(payload, {
    requestId: "r",
    invocationId: "i",
    generation: "g",
    workspace: "/w",
  });
  expect(member(posted, "input")).toEqual(bytes(lossless));
});

test("unary results, stream items and lake errors reach the client byte for byte", () => {
  const result = onlyFrame(relay(initial, incoming("result", `,"value":${lossless}`)));
  expect(Result.getOrThrow(decodeUnary(result)).result).toEqual(bytes(lossless));
  const opened = relay(initial, incoming("stream"));
  const item = onlyFrame(relay(opened.state, incoming("item", `,"value":${lossless}`)));
  expect(item).toEqual(bytes(`${lossless}\n`));
  const error = `{"type":"error", "code":"fixture", "message":"boom", "details":${lossless}}`;
  const failedUnary = onlyFrame(relay(initial, incoming("error", `,"error":${error}`)));
  expect(Result.getOrThrow(decodeUnary(failedUnary)).error).toEqual(bytes(error));
  const failedStream = onlyFrame(relay(opened.state, incoming("error", `,"error":${error}`)));
  expect(member(failedStream, "error")).toEqual(bytes(error));
});

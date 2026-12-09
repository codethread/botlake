import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import { buildInvocation, readInvokePayload } from "../../src/domain/wire/invocation.ts";
import { scan } from "../../src/domain/wire/raw-json.ts";
import { bytes, generate, random, text } from "./support.ts";

const fields = { workspace: "/w<&>", requestId: "r", generation: "g", invocationId: "i" };
const injected = '"workspace":"/w<&>","request_id":"r","generation":"g","invocation_id":"i"';

function build(payload: string): string {
  return text(buildInvocation(Result.getOrThrow(readInvokePayload(bytes(payload))), fields));
}

describe("invocation payload", () => {
  test("forwards other members byte for byte and writes the owned ones once", () => {
    expect(build('{ "name" : "x", "input":[9007199254740993, -0, 1e2] ,"tty_col":null}')).toBe(
      `{"name" : "x","input":[9007199254740993, -0, 1e2],"tty_col":null,${injected}}`,
    );
    expect(build("{}")).toBe(`{${injected}}`);
  });

  test("removes every spelling and repeat of the owned members", () => {
    const payload =
      '{"workspace":"a","w\\u006frkspace":"b","request_id":1,"request\\u005fid":"x","generation":null,' +
      '"invocation_id":{},"invocation\\u005Fid":[],"input":{"workspace":"nested"}}';
    expect(build(payload)).toBe(`{"input":{"workspace":"nested"},${injected}}`);
  });

  test("reads the override from the last workspace member, if it is a string", () => {
    const workspace = (payload: string) =>
      Result.getOrThrow(readInvokePayload(bytes(payload))).workspace;
    expect(workspace('{"workspace":"a","w\\u006frkspace":"b"}')).toBe("b");
    expect(workspace('{"workspace":"a","workspace":null}')).toBeUndefined();
    expect(workspace('{"input":{"workspace":"nested"}}')).toBeUndefined();
    expect(workspace('{"workspace":"\\u00e9"}')).toBe("é");
    expect(workspace('{"workspace":"\\udc00"}')).toBe("\uDC00");
  });

  test("requires one JSON object", () => {
    const failure = (payload?: Uint8Array) => {
      const read = readInvokePayload(payload);
      return Result.isFailure(read) ? read.failure.message : undefined;
    };
    expect(failure(bytes("null"))).toBe("invoke payload must be an object");
    expect(failure(bytes("[1]"))).toBe("invoke payload must be an object");
    expect(failure()).toBe("unexpected end of JSON input");
    expect(failure(bytes('{"a":1} {}'))).toBe("expected one JSON value");
  });

  test("keeps every other member's bytes for generated payloads", () => {
    const next = random(4);
    for (let round = 0; round < 1000; round += 1) {
      const json = `{${Array.from({ length: Math.floor(next() * 5) }, (_, k) => `"${["workspace", `name${k}`, "w\\u006frkspace", `m${k}`, "request_id"][Math.floor(next() * 5)]}" : ${generate(next, 2)}`).join(" , ")}}`;
      const payload = Result.getOrThrow(readInvokePayload(bytes(json)));
      const output = buildInvocation(payload, fields);
      const scanned = Result.getOrThrow(scan(output));
      const owned = new Set(["workspace", "request_id", "generation", "invocation_id"]);
      const kept = payload.members.filter((member) => !owned.has(member.name));
      expect((scanned.members ?? []).map((member) => member.name)).toEqual([
        ...kept.map((member) => member.name),
        ...owned,
      ]);
      kept.forEach((member, index) => {
        const written = scanned.members?.[index];
        expect(
          written === undefined
            ? undefined
            : text(output.subarray(written.start, written.value.end)),
        ).toBe(text(payload.bytes.subarray(member.start, member.value.end)));
      });
    }
  });
});

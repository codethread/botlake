import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import { decodeEnvChange, decodeLakeOptions, decodeRequest } from "../../src/domain/wire/client.ts";
import { decodeInvokeFrame, decodeLakeReply } from "../../src/domain/wire/lake.ts";
import { bytes, text } from "./support.ts";

const envelope = '"protocol_version":1,"request_id":"r"';

describe("request envelope", () => {
  test("only version 1 as an integer token and a nonempty request ID are admitted", () => {
    expect(Result.isSuccess(decodeRequest(bytes(`{${envelope}}`)))).toBe(true);
    for (const version of ["2", "0", "-0", "null", "1.0", "1e0", '"1"', "9007199254740993"])
      expect(
        Result.isFailure(decodeRequest(bytes(`{"protocol_version":${version},"request_id":"r"}`))),
      ).toBe(true);
    expect(Result.isFailure(decodeRequest(bytes('{"protocol_version":1,"request_id":""}')))).toBe(
      true,
    );
  });

  test("workspace and cwd default when absent, but null is not a string", () => {
    expect(Result.getOrThrow(decodeRequest(bytes(`{${envelope}}`)))).toMatchObject({
      requestId: "r",
      workspace: "",
      cwd: "",
      payload: undefined,
    });
    for (const member of ["workspace", "cwd", "operation"])
      expect(Result.isFailure(decodeRequest(bytes(`{${envelope},"${member}":null}`)))).toBe(true);
  });

  test.each(["status", "lake-stop"])("%s reads a null payload as absent", (operation) => {
    const request = `{${envelope},"operation":"${operation}"`;
    expect(Result.getOrThrow(decodeRequest(bytes(`${request},"payload": null }`)))).toEqual(
      Result.getOrThrow(decodeRequest(bytes(`${request}}`))),
    );
  });

  test("invoke refuses a null payload with its authored diagnostic", () => {
    const request = decodeRequest(bytes(`{${envelope},"operation":"invoke","payload":null}`));
    expect(Result.getFailure(request)).toMatchObject({
      value: { message: "invoke payload must be an object" },
    });
  });
});

describe("typed admin payloads", () => {
  test("lake options take an object of strings, including keys named like JS properties", () => {
    const options = Result.getOrThrow(
      decodeLakeOptions(bytes('{"env":{"A":"1","__proto__":"p"}}')),
    );
    expect(Object.entries(options.env ?? {})).toEqual([
      ["A", "1"],
      ["__proto__", "p"],
    ]);
    for (const value of [
      '{"env":{"A":1}}',
      '{"env":{"A":null}}',
      '{"env":[]}',
      '{"env":null}',
      '{"surplus":true}',
      "null",
    ])
      expect(Result.isFailure(decodeLakeOptions(bytes(value)))).toBe(true);
  });

  test("omitted lifecycle options specify no environment override", () => {
    const { payload } = Result.getOrThrow(
      decodeRequest(bytes(`{${envelope},"operation":"lake-stop"}`)),
    );
    expect(Result.getOrThrow(decodeLakeOptions(payload)).env).toBeUndefined();
  });

  test("env changes distinguish an absent value from an empty one", () => {
    expect(Result.getOrThrow(decodeEnvChange(bytes('{"name":"A","value":""}')))).toEqual({
      name: "A",
      value: "",
    });
    expect(Result.getOrThrow(decodeEnvChange(bytes('{"name":"A"}')))).toEqual({
      name: "A",
      value: undefined,
    });
    expect(Result.isFailure(decodeEnvChange(bytes('{"name":"A","value":null}')))).toBe(true);
  });
});

describe("lake envelopes", () => {
  test("control replies admit varied version integers so lifecycle can report incompatibility", () => {
    const prepared = Result.getOrThrow(
      decodeLakeReply(
        bytes(
          '{"v":2,"kind":"prepared","generation":"g","wire_version":2,"name":"n","core_version":"0.1.0"}',
        ),
      ),
    );
    expect(prepared).toMatchObject({
      kind: "prepared",
      v: 2,
      wireVersion: 2,
      name: "n",
      coreVersion: "0.1.0",
      info: undefined,
    });
  });

  test("only an object is allowed for control and invocation errors and ready info", () => {
    for (const json of [
      '{"v":1,"info":"x"}',
      '{"v":1,"info":null}',
      '{"v":1,"error":null}',
      '{"v":1,"kind":"stopped","Kind":"x"}',
      '{"kind":"ready","kind":"stopped"}',
    ])
      expect(Result.isFailure(decodeLakeReply(bytes(json)))).toBe(true);
    expect(
      Result.isFailure(
        decodeInvokeFrame(bytes('{"kind":"error","invocation_id":"i","error":null}')),
      ),
    ).toBe(true);
  });

  test("an explicit null is a stream item; an absent value is not", () => {
    const item = Result.getOrThrow(
      decodeInvokeFrame(bytes('{"kind":"item","invocation_id":"i","value":null}')),
    );
    expect(text(item.value ?? bytes("absent"))).toBe("null");
    const end = Result.getOrThrow(decodeInvokeFrame(bytes('{"kind":"end","invocation_id":"i"}')));
    expect(end.value).toBeUndefined();
    expect(end.contentType).toBe("");
  });
});

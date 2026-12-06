import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import {
  decodeEnvChange,
  decodeLakeOptions,
  decodeProcessHandle,
  decodeProcessLaunch,
  decodeProcessOwned,
  decodeRequest,
} from "../../src/domain/wire/client.ts";
import { decodeInvokeFrame, decodeLakeReply } from "../../src/domain/wire/lake.ts";
import { bytes, text } from "./support.ts";

function failure<A, E extends { message: string }>(
  result: Result.Result<A, E>,
): string | undefined {
  return Result.isFailure(result) ? result.failure.message : undefined;
}

const envelope = '"protocol_version":1,"request_id":"r"';

describe("request envelope", () => {
  test("keeps the payload as its original bytes", () => {
    const payload = '{ "input" : [9007199254740993, -0, 1e2, "\\u00e9"] }';
    const request = Result.getOrThrow(
      decodeRequest(bytes(`{${envelope},"operation":"invoke","payload":${payload}}`)),
    );
    expect(text(request.payload ?? new Uint8Array())).toBe(payload);
    expect(request).toMatchObject({ requestId: "r", operation: "invoke", workspace: "", cwd: "" });
    const absent = Result.getOrThrow(
      decodeRequest(bytes(`{${envelope},"payload":null,"workspace":null}`)),
    );
    expect([text(absent.payload ?? new Uint8Array()), absent.workspace]).toEqual(["null", ""]);
    expect(Result.getOrThrow(decodeRequest(bytes(`{${envelope}}`))).payload).toBeUndefined();
  });

  test("decodes a lone surrogate escape to U+FFFD, as Go does", () => {
    const request = Result.getOrThrow(decodeRequest(bytes(`{${envelope},"workspace":"\\ud800x"}`)));
    expect(request.workspace).toBe("\uFFFDx");
  });

  test("matches member names exactly and refuses repeats", () => {
    expect(failure(decodeRequest(bytes(`{${envelope},"Payload":{}}`)))).toBe(
      'json: unknown field "Payload"',
    );
    expect(failure(decodeRequest(bytes(`{${envelope},"cwd":"a","cwd":"a"}`)))).toBe(
      'json: duplicate field "cwd"',
    );
    expect(failure(decodeRequest(bytes(`{${envelope},"c\\u0077d":"a","cwd":"a"}`)))).toBe(
      'json: duplicate field "cwd"',
    );
  });

  test("accepts only the integer 1 as the version and requires a request ID", () => {
    const required = "protocol_version=1 and request_id are required";
    for (const version of ["2", "0", "-0", "null"])
      expect(
        failure(decodeRequest(bytes(`{"protocol_version":${version},"request_id":"r"}`))),
      ).toBe(required);
    for (const version of ["1.0", "1e0", '"1"', "9007199254740993"])
      expect(
        failure(decodeRequest(bytes(`{"protocol_version":${version},"request_id":"r"}`))),
      ).toBe('json: field "protocol_version" must be an integer');
    expect(failure(decodeRequest(bytes('{"protocol_version":1,"request_id":""}')))).toBe(required);
    expect(failure(decodeRequest(bytes("null")))).toBe(required);
    expect(failure(decodeRequest(bytes("[]")))).toBe("json: expected an object");
    expect(failure(decodeRequest(bytes(" ")))).toBe("EOF");
  });
});

describe("typed payloads", () => {
  test("decode an absent payload as Go does, and null as zero values", () => {
    expect(failure(decodeLakeOptions(bytes("")))).toBe("EOF");
    expect(Result.getOrThrow(decodeLakeOptions(bytes("null")))).toEqual({ env: undefined });
    expect(Result.getOrThrow(decodeEnvChange(bytes("null")))).toEqual({
      name: "",
      value: undefined,
    });
    expect(Result.getOrThrow(decodeProcessOwned(bytes('{"owner":null}')))).toEqual({
      owner: "",
      handle: "",
    });
  });

  test("lake options take an object of strings", () => {
    const options = Result.getOrThrow(
      decodeLakeOptions(bytes('{"env":{"A":"1","__proto__":"p","B":null,"A":"2"}}')),
    );
    // Later repeats win as in a Go map, and `__proto__` stays an ordinary key.
    expect(Object.entries(options.env ?? {})).toEqual([
      ["A", "2"],
      ["__proto__", "p"],
      ["B", ""],
    ]);
    expect(failure(decodeLakeOptions(bytes('{"env":{"A":1}}')))).toBe(
      'json: field "env" must be an object of strings',
    );
    expect(failure(decodeLakeOptions(bytes('{"env":[]}')))).toBe(
      'json: field "env" must be an object of strings',
    );
    expect(failure(decodeLakeOptions(bytes('{"surplus":true}')))).toBe(
      'json: unknown field "surplus"',
    );
  });

  test("env changes tell an absent value from an empty one", () => {
    expect(Result.getOrThrow(decodeEnvChange(bytes('{"name":"A","value":""}')))).toEqual({
      name: "A",
      value: "",
    });
    expect(Result.getOrThrow(decodeEnvChange(bytes('{"name":"A","value":null}')))).toEqual({
      name: "A",
      value: undefined,
    });
    expect(Result.getOrThrow(decodeEnvChange(bytes('{"name":"A"}')))).toEqual({
      name: "A",
      value: undefined,
    });
  });

  test("process payloads keep the launch specification as bytes", () => {
    const spec = '{"argv":["sleep", "1"],"env":{"N":"9007199254740993"}}';
    const launch = Result.getOrThrow(
      decodeProcessLaunch(bytes(`{"owner":"o","key":"k","launch_spec":${spec}}`)),
    );
    expect([launch.owner, launch.key, text(launch.launchSpec ?? new Uint8Array())]).toEqual([
      "o",
      "k",
      spec,
    ]);
    expect(
      Result.getOrThrow(decodeProcessLaunch(bytes('{"launch_spec":null}'))).launchSpec,
    ).toBeUndefined();
    expect(failure(decodeProcessLaunch(bytes('{"launch_spec":[]}')))).toBe(
      'json: field "launch_spec" must be an object',
    );
    expect(failure(decodeProcessHandle(bytes('{"handle":1}')))).toBe(
      'json: field "handle" must be a string',
    );
  });
});

describe("lake replies", () => {
  // Shapes as runner.ts writes them.
  test("decode every kind into Go's flat message", () => {
    const prepared = Result.getOrThrow(
      decodeLakeReply(
        bytes(
          '{"v":1,"kind":"prepared","generation":"g","wire_version":1,"name":"n","core_version":"0.1.0"}',
        ),
      ),
    );
    expect(prepared).toMatchObject({
      kind: "prepared",
      v: 1,
      wireVersion: 1,
      name: "n",
      coreVersion: "0.1.0",
      info: undefined,
    });
    const info = '{"name":"n","coreVersion":"0.1.0","path":"/w","big":9007199254740993}';
    const ready = Result.getOrThrow(
      decodeLakeReply(bytes(`{"v":1,"kind":"ready","generation":"g","info":${info}}`)),
    );
    expect(text(ready.info ?? new Uint8Array())).toBe(info);
    const error = '{"type":"error","code":"runtime","message":"boom","details":null}';
    const failed = Result.getOrThrow(
      decodeLakeReply(
        bytes(`{"v":1,"kind":"failed","generation":"g","phase":"activate","error":${error}}`),
      ),
    );
    expect([failed.phase, text(failed.error ?? new Uint8Array())]).toEqual(["activate", error]);
    expect(
      Result.getOrThrow(decodeLakeReply(bytes('{"v":2,"kind":"prepared","wire_version":2}'))),
    ).toMatchObject({ v: 2, wireVersion: 2 });
  });

  test("refuse unknown, repeated and case-folded members", () => {
    expect(failure(decodeLakeReply(bytes('{"v":1,"kind":"stopped","extra":1}')))).toBe(
      'json: unknown field "extra"',
    );
    expect(failure(decodeLakeReply(bytes('{"v":1,"kind":"stopped","Kind":"x"}')))).toBe(
      'json: unknown field "Kind"',
    );
    expect(failure(decodeLakeReply(bytes('{"v":1,"kind":"ready","kind":"stopped"}')))).toBe(
      'json: duplicate field "kind"',
    );
    expect(failure(decodeLakeReply(bytes('{"v":1} {}')))).toBe("expected one JSON value");
    expect(failure(decodeLakeReply(bytes('{"v":1.0}')))).toBe('json: field "v" must be an integer');
    expect(failure(decodeLakeReply(bytes('{"v":1,"info":"x"}')))).toBe(
      'json: field "info" must be an object',
    );
  });
});

describe("invocation frames", () => {
  test("keep values exactly as the lake wrote them", () => {
    const value = '{"raw":[1e2, -0, 9007199254740993], "s":"\\u003c"}';
    const result = Result.getOrThrow(
      decodeInvokeFrame(
        bytes(`{"kind":"result","invocation_id":"i","value":${value},"content_type":"text/plain"}`),
      ),
    );
    expect([
      result.kind,
      result.invocationId,
      text(result.value ?? new Uint8Array()),
      result.contentType,
    ]).toEqual(["result", "i", value, "text/plain"]);
    expect(
      text(
        Result.getOrThrow(
          decodeInvokeFrame(bytes('{"kind":"item","invocation_id":"i","value":null}')),
        ).value ?? new Uint8Array(),
      ),
    ).toBe("null");
    const end = Result.getOrThrow(decodeInvokeFrame(bytes('{"kind":"end","invocation_id":"i"}')));
    expect([end.value, end.error, end.contentType]).toEqual([undefined, undefined, ""]);
    const error = '{"type":"error","code":"drained","message":"m","details":null}';
    expect(
      text(
        Result.getOrThrow(
          decodeInvokeFrame(bytes(`{"kind":"error","invocation_id":"i","error":${error}}`)),
        ).error ?? new Uint8Array(),
      ),
    ).toBe(error);
  });

  test("refuse anything but one strict object", () => {
    expect(
      failure(decodeInvokeFrame(bytes('{"kind":"item","invocation_id":"i","value":1,"extra":2}'))),
    ).toBe('json: unknown field "extra"');
    expect(failure(decodeInvokeFrame(bytes('{"kind":"item","value":1,"value":2}')))).toBe(
      'json: duplicate field "value"',
    );
    expect(failure(decodeInvokeFrame(bytes('{"kind":"end"}{"kind":"end"}')))).toBe(
      "expected one JSON value",
    );
    expect(failure(decodeInvokeFrame(bytes("")))).toBe("EOF");
  });
});

import { expect, test } from "bun:test";

import * as Result from "effect/Result";

import {
  decodeRequest,
  decodeUnary,
  encodeRequest,
  errorFrame,
} from "../../src/domain/wire/client.ts";
import { expectProtocol } from "./protocol.ts";
import { bytes, text } from "./support.ts";

test("admin request fields round-trip with escaped strings and absent optional members", () => {
  const request = {
    requestId: "r",
    operation: "env-add",
    workspace: "",
    cwd: "/w",
    payload: { name: "K", value: '<&>\n\\"😀' },
  };
  const line = encodeRequest(request);
  expect(text(line)).toEndWith("\n");
  expectProtocol(
    text(line),
    JSON.stringify({
      protocol_version: 1,
      request_id: "r",
      operation: "env-add",
      cwd: "/w",
      payload: request.payload,
    }),
  );
  const decoded = Result.getOrThrow(decodeRequest(line));
  const payload: unknown = JSON.parse(text(decoded.payload ?? bytes("null")));
  expect({ ...decoded, payload }).toEqual(request);
});

test("authored errors retain their fields and message; the reply envelope is strict", () => {
  const err = { type: "error", code: "botlake", message: 'unknown Botlake operation: <&>\n\\"😀' };
  expectProtocol(text(errorFrame(err.message)), JSON.stringify({ ok: false, error: err }));
  for (const json of ['{"OK":false}', '{"ok":false,"result":null,"x":1}', '{"ok":true,"ok":false}'])
    expect(Result.isFailure(decodeUnary(bytes(json)))).toBe(true);
});

/** Client protocol codecs against bytes captured from the Go supervisor and admin client. */
import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  decodeEnvChange,
  decodeLakeOptions,
  decodeRequest,
  encodeRequest,
  errorFrame,
  frame,
} from "../../src/domain/wire/client.ts";
import { Struct } from "../../src/domain/wire/encode.ts";
import { lineFramer, requestLineLimit } from "../../src/domain/wire/framer.ts";
import wireCodec from "../vectors/wire/codec.json";
import wireGo from "../vectors/wire/go.json";
import { members, rebuild, wireError } from "./rebuild.ts";
import { bytes, text } from "./support.ts";

const decoderProse = /^(?:json: |invalid character |unexpected end of JSON input$)/u;
const preDispatch = new Set([
  "EOF",
  "expected one JSON value",
  "protocol_version=1 and request_id are required",
]);

/** The first line Go's scanner reads from these bytes, or undefined when it reads none. */
function firstLine(input: Uint8Array): Uint8Array | undefined {
  const framer = lineFramer(requestLineLimit);
  const pushed = framer.push(input);
  return pushed.lines[0] ?? (pushed.error === undefined ? framer.end().lines[0] : undefined);
}

function reply(name: string): string {
  const vector = wireGo.find((candidate) => candidate.case === name);
  if (vector?.observation.reply === undefined) throw new Error(`no wire reply for ${name}`);
  return vector.observation.reply;
}

describe("client protocol against Go", () => {
  // Go reads one line, decodes it strictly, checks the version and request ID, then dispatches.
  for (const { case: name, observation } of wireGo) {
    // Transport timing observations are not codec transcripts.
    if (observation.returnedStatusReply !== undefined) continue;
    test(`request ${name}`, () => {
      const padding =
        "padWithSpacesTo" in observation
          ? observation.padWithSpacesTo - observation.request.length
          : 0;
      const suffix = "suffix" in observation ? observation.suffix : "";
      const line = firstLine(bytes(`${observation.request}${" ".repeat(padding)}${suffix}`));
      if (line === undefined) {
        // Go closes without a reply when the line is too long or absent.
        expect(observation.reply).toBe("");
        return;
      }
      const goError = wireError(members(observation.reply));
      const request = decodeRequest(line);
      if (name === "case-fold" || name === "duplicate-key") {
        // Recorded divergence: Go folds case and keeps the last duplicate; Bun refuses both.
        expect(Result.isFailure(request) && request.failure.message).toBe(
          name === "case-fold"
            ? 'json: unknown field "Operation"'
            : 'json: duplicate field "operation"',
        );
        return;
      }
      if (name === "unknown-payload-field") {
        // The envelope is valid; Go refuses the payload in the same words.
        const options = decodeLakeOptions(Result.getOrThrow(request).payload);
        expect(Result.isFailure(options) && text(errorFrame(options.failure.message))).toBe(
          observation.reply,
        );
        return;
      }
      const goRefused =
        goError !== undefined &&
        (decoderProse.test(goError.message) || preDispatch.has(goError.message));
      expect(Result.isFailure(request)).toBe(goRefused);
      if (Result.isFailure(request)) {
        // Same frame and code; only the decoder's prose may differ.
        if (text(errorFrame(request.failure.message)) !== observation.reply)
          expect(decoderProse.test(goError?.message ?? "")).toBe(true);
        return;
      }
      if (name.startsWith("env-"))
        expect(Result.isSuccess(decodeEnvChange(request.success.payload))).toBe(true);
      if (["lake-start", "lake-install-start", "lake-restart", "lake-stop"].includes(name))
        expect(Result.isSuccess(decodeLakeOptions(request.success.payload))).toBe(true);
      expect(rebuild(observation.reply)).toBe(observation.reply);
    });
  }

  test("results Go encodes rebuild byte for byte from values", () => {
    expect(text(frame({ ok: true, result: { name: "BOTLAKE_PARITY_VALUE", action: "add" } }))).toBe(
      reply("env-add"),
    );
    expect(text(frame({ ok: true, result: { ready: true } }))).toBe(reply("restart-host"));
    expect(text(frame({ ok: true, result: { stopping: true } }))).toBe(reply("stop"));
    const status = {
      pid: 1,
      botlakeVersion: "0.3.4",
      supervisorBuildId: "@parity:build",
      protocolVersion: 1,
      hostPid: 0,
      hostReady: true,
      hostError: "",
      lakePids: {},
      members: [],
      activeProcesses: {},
    };
    expect(text(frame({ ok: true, result: status }))).toBe(reply("status-empty"));
    const Member = Schema.Struct({
      result: Schema.Struct({
        path: Schema.String,
        name: Schema.String,
        coreVersion: Schema.String,
        lakeWireVersion: Schema.Number,
      }),
    });
    const { result } = Schema.decodeUnknownSync(Schema.fromJsonString(Member))(reply("lake-start"));
    // Member is a Go struct: declaration order, not sorted.
    expect(text(frame({ ok: true, result: new Struct({ ...result }) }))).toBe(reply("lake-start"));
  });

  test("Go's string escaping, including HTML and a lone surrogate", () => {
    const { request, reply: escaped } = wireCodec.escapedError;
    const decoded = Result.getOrThrow(decodeRequest(bytes(request)));
    expect(text(errorFrame(`unknown Botlake operation: ${decoded.operation}`))).toBe(escaped);
  });

  test("request lines as Go's admin client writes them", () => {
    for (const line of wireCodec.clientRequests) {
      const request = Result.getOrThrow(decodeRequest(bytes(line)));
      const change = request.operation.startsWith("env-")
        ? Result.getOrThrow(decodeEnvChange(request.payload))
        : undefined;
      // EnvChange is a Go struct with an omitempty value.
      const payload =
        change === undefined ? null : new Struct({ name: change.name, value: change.value });
      expect(text(encodeRequest({ ...request, payload }))).toBe(line);
    }
  });
});

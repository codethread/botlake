import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeString, maxDepth, scan, slice } from "../../src/domain/wire/json.ts";
import { bytes, generate, numbers, parses, random, text } from "./support.ts";

function valid(input: Uint8Array): boolean {
  return Result.isSuccess(scan(input));
}

describe("scan", () => {
  test("agrees with JSON.parse on generated and mutated texts", () => {
    const next = random(1);
    const significant = [
      '"',
      "\\",
      "{",
      "}",
      "[",
      "]",
      ",",
      ":",
      " ",
      "-",
      "0",
      "e",
      ".",
      "u",
      "n",
    ];
    for (let round = 0; round < 4000; round += 1) {
      const json = generate(next, 0);
      expect(valid(bytes(json))).toBe(true);
      const at = Math.floor(next() * (json.length + 1));
      const mutated =
        next() < 0.5
          ? json.slice(0, at) + json.slice(at + 1)
          : json.slice(0, at) +
            significant[Math.floor(next() * significant.length)] +
            json.slice(at);
      expect({ mutated, valid: valid(bytes(mutated)) }).toEqual({
        mutated,
        valid: parses(mutated),
      });
    }
  });

  test("checks the number grammar without decoding", () => {
    for (const token of numbers) {
      expect({ token, valid: valid(bytes(token)) }).toEqual({ token, valid: parses(token) });
      const input = bytes(`[${token}]`);
      const scanned = scan(input);
      if (Result.isSuccess(scanned))
        expect(text(slice(input, scanned.success.value))).toBe(`[${token}]`);
    }
  });

  test("returns the value span inside surrounding whitespace", () => {
    const input = bytes(' \r\n\t{"a":1} \n');
    expect(Result.getOrThrow(scan(input)).value).toEqual({ start: 4, end: 11 });
    expect(valid(bytes(""))).toBe(false);
    expect(valid(bytes(" "))).toBe(false);
  });

  test("reports one JSON value as Go words it", () => {
    const failure = scan(bytes("{} {}"));
    expect(Result.isFailure(failure) && failure.failure.message).toBe("expected one JSON value");
  });

  test("yields top-level members with exact spans, duplicates and escaped names included", () => {
    const json =
      '{ "w\\u006frkspace" : 9007199254740993 ,"a":{"workspace":[1e2, -0]},"workspace":"x\\"y" , "😀":null}';
    const input = bytes(json);
    const members = Result.getOrThrow(scan(input)).members ?? [];
    expect(members.map((member) => member.name)).toEqual(["workspace", "a", "workspace", "😀"]);
    expect(members.map((member) => text(slice(input, member.value)))).toEqual([
      "9007199254740993",
      '{"workspace":[1e2, -0]}',
      '"x\\"y"',
      "null",
    ]);
    expect(text(slice(input, members[0]?.member ?? { start: 0, end: 0 }))).toBe(
      '"w\\u006frkspace" : 9007199254740993',
    );
    expect(decodeString(input, members[2]?.value ?? { start: 0, end: 0 })).toBe('x"y');
  });

  test("yields no members for other values", () => {
    expect(Result.getOrThrow(scan(bytes("[1]"))).members).toBeUndefined();
    expect(Result.getOrThrow(scan(bytes("{}"))).members).toEqual([]);
  });

  test("members of generated objects match their decoded names", () => {
    const next = random(2);
    for (let round = 0; round < 1000; round += 1) {
      const json = generate(next, 3);
      const scanned = Result.getOrThrow(scan(bytes(json)));
      if (scanned.members === undefined) continue;
      const input = bytes(json);
      // Duplicates collapse in JSON.parse, so compare names in order and each last value.
      const parsed = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
        JSON.parse(json),
      );
      const last = new Map(scanned.members.map((member) => [member.name, member.value]));
      expect(new Set(scanned.members.map((member) => member.name))).toEqual(
        new Set(Object.keys(parsed)),
      );
      for (const [name, span] of last)
        expect(JSON.parse(text(slice(input, span)))).toEqual(parsed[name]);
    }
  });

  test("limits nesting to Go's depth", () => {
    expect(valid(bytes(`${"[".repeat(maxDepth)}${"]".repeat(maxDepth)}`))).toBe(true);
    const deep = scan(bytes(`${"[".repeat(maxDepth + 1)}${"]".repeat(maxDepth + 1)}`));
    expect(Result.isFailure(deep) && deep.failure.message).toBe("exceeded max depth");
    expect(valid(bytes('{"a":'.repeat(maxDepth) + "1" + "}".repeat(maxDepth)))).toBe(true);
    expect(valid(bytes('{"a":'.repeat(maxDepth + 1) + "1" + "}".repeat(maxDepth + 1)))).toBe(false);
    expect(Result.isFailure(scan(bytes("[[1]]"), 1))).toBe(true);
  });

  test("rejects control characters, bad escapes and malformed UTF-8 in strings", () => {
    for (const json of ['"\u0001"', '"\\x"', '"\\u12"', '"\\u12g4"', '"abc', '"\\'])
      expect(valid(bytes(json))).toBe(false);
    expect(valid(bytes('"\u007F\\u0000\\ud800"'))).toBe(true);
    const malformed = [
      [0x80],
      [0xc0, 0x80],
      [0xc2],
      [0xe0, 0x80, 0x80],
      [0xed, 0xa0, 0x80],
      [0xe2, 0x82],
      [0xf0, 0x80, 0x80, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
      [0xff],
    ];
    for (const sequence of malformed)
      expect(valid(new Uint8Array([0x22, ...sequence, 0x22]))).toBe(false);
    for (const char of ["é", "ﬀ", "😀", "\u{10FFFF}", "\u{800}"])
      expect(valid(bytes(`"${char}"`))).toBe(true);
    // Non-ASCII outside a string is a syntax error.
    expect(valid(bytes("é"))).toBe(false);
  });
});

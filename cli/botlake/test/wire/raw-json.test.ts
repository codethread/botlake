import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeString, maxDepth, scan, slice } from "../../src/domain/wire/raw-json.ts";
import { bytes, generate, numbers, parses, random, text } from "./support.ts";

function valid(input: Uint8Array): boolean {
  return Result.isSuccess(scan(input, "all"));
}

describe("scan", () => {
  // The scanner must accept every generated text and give JSON.parse's verdict on a one-character
  // mutation of it. Each mutation kind runs from four independent seeds, so every case is a small
  // deterministic slice that replays alone and stays far below the unit budget.
  const significant = ['"', "\\", "{", "}", "[", "]", ",", ":", " ", "-", "0", "e", ".", "u", "n"];
  const mutations: Record<string, (json: string, next: () => number) => string> = {
    "deleting a character": (json, next) => {
      const at = Math.floor(next() * (json.length + 1));
      return json.slice(0, at) + json.slice(at + 1);
    },
    "inserting a significant character": (json, next) => {
      const at = Math.floor(next() * (json.length + 1));
      return (
        json.slice(0, at) + significant[Math.floor(next() * significant.length)] + json.slice(at)
      );
    },
  };
  for (const [kind, mutate] of Object.entries(mutations)) {
    test.each([1, 2, 3, 4])(
      `agrees with JSON.parse on generated texts after ${kind}, seed %d`,
      (seed) => {
        const next = random(seed);
        for (let round = 0; round < 500; round += 1) {
          const json = generate(next, 0);
          expect(valid(bytes(json))).toBe(true);
          const mutated = mutate(json, next);
          expect({ mutated, valid: valid(bytes(mutated)) }).toEqual({
            mutated,
            valid: parses(mutated),
          });
        }
      },
    );
  }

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

  test("refuses trailing JSON data", () => {
    const failure = scan(bytes("{} {}"));
    expect(Result.isFailure(failure) && failure.failure.message).toBe("expected one JSON value");
  });

  test("yields top-level members with exact spans, duplicates and escaped names included", () => {
    const json =
      '{ "w\\u006frkspace" : 9007199254740993 ,"a":{"workspace":[1e2, -0]},"workspace":"x\\"y" , "😀":null}';
    const input = bytes(json);
    const members = Result.getOrThrow(scan(input, "all")).members ?? [];
    expect(members.map((member) => member.name)).toEqual(["workspace", "a", "workspace", "😀"]);
    expect(members.map((member) => text(slice(input, member.value)))).toEqual([
      "9007199254740993",
      '{"workspace":[1e2, -0]}',
      '"x\\"y"',
      "null",
    ]);
    expect(text(input.subarray(members[0]?.start, members[0]?.value.end))).toBe(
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
      const scanned = Result.getOrThrow(scan(bytes(json), "all"));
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

  test("enforces the scanner nesting limit", () => {
    expect(valid(bytes(`${"[".repeat(maxDepth)}${"]".repeat(maxDepth)}`))).toBe(true);
    const deep = scan(bytes(`${"[".repeat(maxDepth + 1)}${"]".repeat(maxDepth + 1)}`));
    expect(Result.isFailure(deep) && deep.failure.message).toBe("JSON nesting limit exceeded");
    expect(valid(bytes('{"a":'.repeat(maxDepth) + "1" + "}".repeat(maxDepth)))).toBe(true);
    expect(valid(bytes('{"a":'.repeat(maxDepth + 1) + "1" + "}".repeat(maxDepth + 1)))).toBe(false);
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

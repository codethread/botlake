/** Values the supervisor decodes, prints or re-encodes the way Go does. */
import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import { DecodeError } from "../../src/domain/wire/decode.ts";
import { goQuote, goValue, sprint } from "../../src/domain/wire/go-value.ts";
import { decodeLakeReply } from "../../src/domain/wire/lake.ts";
import { bytes, text } from "./support.ts";

describe("Go decoding of lake values", () => {
  test("a reply number that overflows float64 is a decode failure, as in Go", () => {
    const line = (info: string) => bytes(`{"v":1,"kind":"ready","generation":"g","info":${info}}`);
    expect(Result.isSuccess(decodeLakeReply(line('{"n":1e308}')))).toBe(true);
    expect(decodeLakeReply(line('{"n":[1e400]}'))).toEqual(
      Result.fail(
        new DecodeError({ message: "json: cannot unmarshal number into Go value of type float64" }),
      ),
    );
  });

  test("values nested as deep as the scanner allows still render", () => {
    const depth = 10_000;
    const nested = bytes(`${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`);
    expect(text(goValue(nested))).toBe(text(nested));
    expect(sprint(nested)).toStartWith("map[a:map[a:");
  });

  test("lake-info re-encodes as a Go map", () => {
    expect(text(goValue(bytes('{"b":"<&>","a":[1e2,-0,9007199254740993],"a":true}')))).toBe(
      '{"a":true,"b":"\\u003c\\u0026\\u003e"}',
    );
    expect(text(goValue(bytes("[1e2,-0,9007199254740993]")))).toBe("[100,-0,9007199254740992]");
  });
});

describe("Go formatting", () => {
  // Captured from Go 1.26 with fmt.Sprintf("%v") of json.Unmarshal into any, and "%q".
  test.each([
    ["null", "<nil>"],
    ["true", "true"],
    ['"s p"', "s p"],
    ["-0", "-0"],
    ["5000", "5000"],
    ["123456", "123456"],
    ["1234567", "1.234567e+06"],
    ["1e6", "1e+06"],
    ["0.0001", "0.0001"],
    ["0.00001", "1e-05"],
    ["-2.25e-7", "-2.25e-07"],
    ["9007199254740993", "9.007199254740992e+15"],
    ["1e21", "1e+21"],
    ["123456789012", "1.23456789012e+11"],
    ['[1,"a",[true,null],{}]', "[1 a [true <nil>] map[]]"],
    ['{"b":{"z":1,"a":[]},"a":"x y","é":2,"A":3}', "map[A:3 a:x y b:map[a:[] z:1] é:2]"],
  ])("%%v of %s", (json, expected) => {
    expect(sprint(bytes(json))).toBe(expected);
  });

  test("%v of absence", () => {
    expect(sprint()).toBe("<nil>");
  });

  test.each([
    ["ok", '"ok"'],
    ['a"b\\c', '"a\\"b\\\\c"'],
    ["tab\tnl\n\u0001\u007F", '"tab\\tnl\\n\\x01\\x7f"'],
    ["é😀", '"é😀"'],
    [" ", '"\\u2028"'],
    ["", '""'],
  ])("%%q of %j", (value, expected) => {
    expect(goQuote(value)).toBe(expected);
  });
});

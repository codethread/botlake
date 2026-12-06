import { expect, test } from "bun:test";

import { parseFlags } from "../src/entrypoints/flags.ts";

const flags = { workspace: "string", install: "boolean" } as const;
const parse = (...args: string[]) => parseFlags(args, flags);

test("strings take the next token literally, booleans never do; repeats overwrite", () => {
  expect(
    parse("--workspace", "--", "-workspace=a=b", "-install=False", "--install", "false", "-h"),
  ).toEqual({ values: { workspace: "a=b", install: true }, rest: ["false", "-h"], help: false });
  expect(parse("--workspace=").values.workspace).toBe("");
  expect(parse("-workspace", "--install").values.workspace).toBe("--install");
  for (const spelling of ["1", "t", "T", "TRUE", "true", "True"])
    expect(parse(`-install=${spelling}`).values.install).toBe(true);
  for (const spelling of ["0", "f", "F", "FALSE", "false", "False"])
    expect(parse(`--install=${spelling}`).values.install).toBe(false);
});

test("the terminator is consumed, a single dash or positional ends parsing", () => {
  expect(parse("--", "--install").rest).toEqual(["--install"]);
  expect(parse("-", "--install").rest).toEqual(["-", "--install"]);
  expect(parse("value", "-h").help).toBe(false);
  for (const arg of ["-h", "-help", "--h=0", "--help"]) expect(parse(arg, "--bad").help).toBe(true);
});

test("Go diagnostics preserve the original flag spelling for bad syntax only", () => {
  for (const arg of ["---", "---install", "-=", "--=x"])
    expect(() => parse(arg)).toThrow(`bad flag syntax: ${arg}`);
  expect(() => parse("--workspace")).toThrow("flag needs an argument: -workspace");
  expect(() => parse("--constructor=1")).toThrow("flag provided but not defined: -constructor");
  expect(() => parse("-install=TrUe")).toThrow(
    'invalid boolean value "TrUe" for -install: parse error',
  );
  expect(() => parse("-install=\u0007\u0001\n")).toThrow(
    'invalid boolean value "\\a\\x01\\n" for -install: parse error',
  );
});

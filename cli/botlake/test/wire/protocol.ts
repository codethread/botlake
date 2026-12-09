import { expect } from "bun:test";

const numberToken = Symbol("number token");

/** Unlike ordinary JSON comparisons, this also distinguishes number spellings and magnitudes. */
function protocol(json: string): unknown {
  return JSON.parse(json, (_key, value: unknown, context?: { readonly source: string }) => {
    if (typeof value !== "number") return value;
    if (context === undefined) throw new Error("JSON.parse did not supply a number token");
    return { [numberToken]: context.source };
  });
}

export function expectProtocol(
  actual: string | readonly string[],
  expected: string | readonly string[],
) {
  expect(
    typeof actual === "string" ? protocol(actual) : actual.map((line) => protocol(line)),
  ).toEqual(
    typeof expected === "string" ? protocol(expected) : expected.map((line) => protocol(line)),
  );
}

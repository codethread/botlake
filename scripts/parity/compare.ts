import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { Tape } from "./trace.ts";

const scope = z.strictObject({
  area: z.string(),
  case: z.string(),
  component: z.enum(["supervisor", "admin"]),
  field: z.string().regex(/^\/.+/u),
  reason: z.string().min(1),
  reserved: z.literal(true).optional(),
});
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const allowlist = z.array(
  z.discriminatedUnion("compare", [
    scope.extend({ compare: z.literal("nonzero-exit"), go: z.literal(2) }),
    scope.extend({ compare: z.literal("unchanged"), member: z.array(z.string()).min(1) }),
    scope.extend({ compare: z.literal("transition"), go: scalar, bun: scalar }),
    scope.extend({
      compare: z.literal("member-transition"),
      member: z.array(z.string()).min(1),
      go: z.string(),
      bun: z.string(),
    }),
    scope.extend({
      compare: z.enum(["json-tokens", "decoder-prose"]),
      member: z.array(z.string()).min(1),
    }),
  ]),
);
export type Rules = z.infer<typeof allowlist>;

// A lossless lexical walk of a *validated* frame. Never turn forwarded numeric tokens into
// Number. Retain repeated members, lexical order and even -0 vs 0, including inside arrays.
function tokens(frame: string) {
  // Validate syntax; never use the decoded numbers.
  JSON.parse(frame);
  return [
    ...frame.matchAll(
      /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\]:,]/gu,
    ),
  ].map((match) => ({ raw: match[0], at: match.index }));
}
type Tokens = ReturnType<typeof tokens>;
function endOfValue(items: Tokens, start: number): number {
  let depth = 0;
  for (let i = start; i < items.length; i++) {
    const raw = items[i]?.raw;
    if (raw === "{" || raw === "[") depth++;
    if (raw === "}" || raw === "]") depth--;
    if (depth === 0) return i + 1;
  }
  throw new Error("Unterminated value");
}
function member(frame: string, path: string[]) {
  const items = tokens(frame);
  let index = 0;
  for (const key of path) {
    if (items[index]?.raw !== "{") return null;
    let found: number | undefined;
    for (let i = index + 1; items[i]?.raw !== "}";) {
      const name = items[i];
      if (name === undefined) throw new Error("Expected member name");
      if (JSON.parse(name.raw) === key) {
        // Ambiguous fields cannot use a prose exemption.
        if (found !== undefined) return null;
        found = i + 2;
      }
      i = endOfValue(items, i + 2);
      if (items[i]?.raw === ",") i++;
    }
    if (found === undefined) return null;
    index = found;
  }
  const end = endOfValue(items, index);
  const first = items[index],
    last = items[end - 1];
  if (first === undefined || last === undefined) throw new Error("Missing value span");
  return {
    prefix: frame.slice(0, first.at),
    suffix: frame.slice(last.at + last.raw.length),
    value: items.slice(index, end).map((t) => t.raw),
  };
}
function unescapeStrings(parts: string[]) {
  return parts.map((part) => (part.startsWith('"') ? JSON.stringify(JSON.parse(part)) : part));
}
function permitted(rule: Rules[number], expected: Data, actual: Data) {
  if (rule.compare === "unchanged") return false;
  if (rule.compare === "nonzero-exit")
    return (
      expected === rule.go &&
      typeof actual === "number" &&
      Number.isInteger(actual) &&
      actual > 0 &&
      actual <= 255
    );
  if (rule.compare === "transition") return expected === rule.go && actual === rule.bun;
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  try {
    const a = member(expected, rule.member),
      b = member(actual, rule.member);
    if (a === null || b === null || a.prefix !== b.prefix || a.suffix !== b.suffix) return false;
    if (rule.compare === "member-transition")
      return (
        a.value.length === 1 &&
        b.value.length === 1 &&
        JSON.parse(a.value.join("")) === rule.go &&
        JSON.parse(b.value.join("")) === rule.bun
      );
    if (rule.compare === "json-tokens")
      return isDeepStrictEqual(unescapeStrings(a.value), unescapeStrings(b.value));
    const message: unknown = JSON.parse(b.value.join(""));
    return (
      typeof message === "string" && message.trim() !== "" && a.value[0]?.startsWith('"') === true
    );
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}
type Data = z.core.util.JSONType;
const ABSENT = Symbol("absent");
function describe(value: Data | typeof ABSENT) {
  return value === ABSENT ? "<omitted>" : JSON.stringify(value);
}
export function differences(
  category: string,
  oracle: Tape,
  candidate: Tape,
  rules: Rules,
): string[] {
  const errors: string[] = [];
  // A named transition is evidence about both implementations, not just permission to
  // differ. Failing to exercise it (including losing its field) must fail the replay.
  const outstanding = new Set(
    rules.filter(
      (rule) =>
        rule.case.startsWith(category + "/") &&
        (rule.compare === "transition" || rule.compare === "member-transition"),
    ),
  );
  const order = (records: Tape) => records.map((row) => row.case);
  if (!isDeepStrictEqual(order(oracle), order(candidate)))
    return [
      `${category} case names/order: expected ${JSON.stringify(order(oracle))}, got ${JSON.stringify(order(candidate))}`,
    ];
  for (const [index, left] of oracle.entries()) {
    const name = `${category}/${left.case}`;
    function compare(field: string, a: Data | typeof ABSENT, b: Data | typeof ABSENT): void {
      if (a === b) return;
      if (a !== ABSENT && b !== ABSENT) {
        const match = rules.find(
          (rule) => rule.case === name && rule.field === field && permitted(rule, a, b),
        );
        if (match !== undefined) {
          outstanding.delete(match);
          return;
        }
      }
      if (Array.isArray(a) && Array.isArray(b)) {
        for (let i = 0; i < Math.max(a.length, b.length); i++)
          compare(
            `${field}/${i}`,
            i in a ? (a.at(i) ?? null) : ABSENT,
            i in b ? (b.at(i) ?? null) : ABSENT,
          );
      } else if (
        a !== null &&
        b !== null &&
        typeof a === "object" &&
        typeof b === "object" &&
        !Array.isArray(a) &&
        !Array.isArray(b)
      ) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
          compare(
            `${field}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
            Object.hasOwn(a, key) ? (a[key] ?? null) : ABSENT,
            Object.hasOwn(b, key) ? (b[key] ?? null) : ABSENT,
          );
      } else errors.push(`${name}${field}:\n- ${describe(a)}\n+ ${describe(b)}`);
    }
    compare("", left.observation, candidate[index]?.observation ?? ABSENT);
  }
  for (const rule of outstanding)
    errors.push(`Expected transition was not observed: ${rule.case}${rule.field}`);
  return errors;
}

/**
 * JSON values as Go sees them after decoding into `any`: numbers become float64, objects become
 * maps. Used where Go re-encodes or prints a value the supervisor did not write itself.
 */
import { quote } from "./encode.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * A validated JSON value as Go re-encodes it after decoding into `any`: keys sort as a Go map's,
 * the last duplicate wins, strings take Go's escaping and numbers round through float64. Go's
 * float64 encoding and JavaScript's number formatting agree except for negative zero. Written with
 * an explicit stack, since values may nest as deep as the scanner allows.
 */
export function goValue(bytes: Uint8Array): Uint8Array {
  const out: string[] = [];
  const work: ({ readonly value: Json } | string)[] = [{ value: parse(bytes) }];
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    const { value } = next;
    if (value === null || typeof value !== "object") {
      out.push(scalar(value));
      continue;
    }
    const entries = isArray(value)
      ? value.map((item) => ["", item] as const)
      : Object.entries(value)
          .toSorted(([a], [b]) => compareBytes(a, b))
          .map(([key, item]) => [`${quote(key)}:`, item] as const);
    const parts: ({ readonly value: Json } | string)[] = [isArray(value) ? "[" : "{"];
    for (const [index, [prefix, item]] of entries.entries())
      parts.push(`${index > 0 ? "," : ""}${prefix}`, { value: item });
    parts.push(isArray(value) ? "]" : "}");
    work.push(...parts.toReversed());
  }
  return encoder.encode(out.join(""));
}

/** False when Go could not decode the value into `any`: a number overflows float64. */
export function fitsFloat64(bytes: Uint8Array): boolean {
  const work: Json[] = [parse(bytes)];
  for (let value = work.pop(); value !== undefined; value = work.pop()) {
    if (typeof value === "number" && !Number.isFinite(value)) return false;
    if (value !== null && typeof value === "object")
      work.push(...(isArray(value) ? value : Object.values(value)));
  }
  return true;
}

/** A JSON value, or its absence (Go's nil), as `fmt` prints it with `%v`. */
export function sprint(bytes?: Uint8Array): string {
  return bytes === undefined ? "<nil>" : formatValue(parse(bytes));
}

/** A string as `fmt` prints it with `%q`. */
export function goQuote(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const short = quoteEscapes.get(char);
    if (short !== undefined) out += short;
    else if (code < 0x20 || code === 0x7f) out += `\\x${hex(code, 2)}`;
    else if (code < 0x80 || !unprintable.test(char)) out += char;
    else out += code > 0xffff ? `\\U${hex(code, 8)}` : `\\u${hex(code, 4)}`;
  }
  return `${out}"`;
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

function parse(bytes: Uint8Array): Json {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse yields JSON values.
  return JSON.parse(utf8.decode(bytes)) as Json;
}

function scalar(value: null | boolean | number | string): string {
  if (typeof value === "string") return quote(value);
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  return String(value);
}

/** Iterative, like `goValue`: the scanner admits nesting deeper than the call stack allows. */
function formatValue(root: Json): string {
  const out: string[] = [];
  const work: ({ readonly value: Json } | string)[] = [{ value: root }];
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    const { value } = next;
    if (value === null) out.push("<nil>");
    else if (typeof value === "number") out.push(formatFloat(value));
    else if (typeof value !== "object") out.push(String(value));
    else {
      const entries = isArray(value)
        ? value.map((item) => ["", item] as const)
        : Object.entries(value)
            .toSorted(([a], [b]) => compareBytes(a, b))
            .map(([key, item]) => [`${key}:`, item] as const);
      const parts: ({ readonly value: Json } | string)[] = [isArray(value) ? "[" : "map["];
      for (const [index, [prefix, item]] of entries.entries())
        parts.push(`${index > 0 ? " " : ""}${prefix}`, { value: item });
      parts.push("]");
      work.push(...parts.toReversed());
    }
  }
  return out.join("");
}

/** `%v` of a float64: shortest digits, in exponent form outside [1e-4, 1e6). */
function formatFloat(value: number): string {
  if (Object.is(value, -0)) return "-0";
  const [mantissa = "", exponentText = "0"] = value.toExponential().split("e");
  const exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 6) return String(value);
  return `${mantissa}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

function isArray(value: Json): value is readonly Json[] {
  return Array.isArray(value);
}

const quoteEscapes: ReadonlyMap<string, string> = new Map([
  ['"', '\\"'],
  ["\\", "\\\\"],
  ["\u0007", "\\a"],
  ["\b", "\\b"],
  ["\f", "\\f"],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
  ["\v", "\\v"],
]);

/** Go's `unicode.IsPrint` is false for these: other categories and every space but U+0020. */
const unprintable = /^[\p{C}\p{Z}]$/u;

function hex(code: number, width: number): string {
  return code.toString(16).padStart(width, "0");
}

const encoder = new TextEncoder();

function compareBytes(a: string, b: string): number {
  return Buffer.compare(encoder.encode(a), encoder.encode(b));
}

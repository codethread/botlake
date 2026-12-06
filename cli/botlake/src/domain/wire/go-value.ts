/**
 * JSON values as Go sees them after decoding into `any`: numbers become float64, objects become
 * maps. Used where Go re-encodes or prints a value the supervisor did not write itself.
 */
import type { GoJson } from "./encode.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * A validated JSON value decoded as Go decodes into `any`, ready for `encodeLine`: keys sort as a
 * Go map's, the last duplicate wins and numbers round through float64. Go's float64 encoding and
 * JavaScript's number formatting agree except for negative zero.
 */
export function goValue(bytes: Uint8Array): GoJson {
  return toGo(parse(bytes));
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

function toGo(value: Json): GoJson {
  if (typeof value === "number") return new TextEncoder().encode(formatNumber(value));
  if (value === null || typeof value !== "object") return value;
  if (isArray(value)) return value.map((item) => toGo(item));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toGo(item)]));
}

function formatNumber(value: number): string {
  return Object.is(value, -0) ? "-0" : String(value);
}

function formatValue(value: Json): string {
  if (value === null) return "<nil>";
  if (typeof value === "number") return formatFloat(value);
  if (typeof value !== "object") return String(value);
  if (isArray(value)) return `[${value.map((item) => formatValue(item)).join(" ")}]`;
  const entries = Object.entries(value).toSorted(([a], [b]) => compareBytes(a, b));
  return `map[${entries.map(([key, item]) => `${key}:${formatValue(item)}`).join(" ")}]`;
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

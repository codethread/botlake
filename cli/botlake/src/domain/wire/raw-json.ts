import * as Data from "effect/Data";
import * as Result from "effect/Result";

/** Cap the scanner stack at 10,000 nested containers, independent of the line-size limit. */
export const maxDepth = 10_000;

/** A half-open byte range `[start, end)` into the scanned bytes. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/** One top-level member of an object, by its decoded name. */
export interface Member {
  readonly name: string;
  /** Offset of the opening quote of the name. */
  readonly start: number;
  readonly value: Span;
}

/** Bytes that are not exactly one JSON value, or nest deeper than allowed. */
export class JsonSyntaxError extends Data.TaggedError("JsonSyntaxError")<{
  readonly message: string;
  readonly offset: number;
}> {}

const utf8 = new TextDecoder();
const noRepeats = new Set<string>();

/** One scanned JSON value, with the top-level members when it is an object. */
export interface Scanned {
  readonly value: Span;
  /** In order; undefined unless the value is an object. */
  readonly members: readonly Member[] | undefined;
}

/**
 * Validates that `bytes` hold exactly one JSON value, optionally surrounded by whitespace.
 * Numbers are checked against the grammar and never decoded. Strings must be valid UTF-8.
 * The root object rejects repeated decoded names unless the caller explicitly allows them.
 */
export function scan(
  bytes: Uint8Array,
  allowRepeated: ReadonlySet<string> | "all" = noRepeats,
): Result.Result<Scanned, JsonSyntaxError> {
  const members: Member[] = [];
  try {
    const value = scanOrThrow(bytes, members, allowRepeated);
    return Result.succeed({
      value,
      members: bytes[value.start] === LEFT_BRACE ? members : undefined,
    });
  } catch (error) {
    if (error instanceof JsonSyntaxError) return Result.fail(error);
    throw error;
  }
}

/** The bytes of `span`. */
export function slice(bytes: Uint8Array, span: Span): Uint8Array {
  return bytes.subarray(span.start, span.end);
}

/** True when the span holds the literal `null`. */
export function isNull(bytes: Uint8Array, span: Span): boolean {
  return span.end - span.start === 4 && bytes[span.start] === N;
}

/** True when the span holds a string. */
export function isString(bytes: Uint8Array, span: Span): boolean {
  return bytes[span.start] === QUOTE;
}

/** True when the span holds an object. */
export function isObject(bytes: Uint8Array, span: Span): boolean {
  return bytes[span.start] === LEFT_BRACE;
}

/** Decodes a string span whose syntax and UTF-8 were already validated by the scanner. */
export function decodeString(bytes: Uint8Array, span: Span): string {
  const text = utf8.decode(slice(bytes, span));
  if (!text.includes("\\")) return text.slice(1, -1);
  const value: unknown = JSON.parse(text);
  if (typeof value !== "string") throw new TypeError("span is not a JSON string");
  return value;
}

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const PLUS = 0x2b;
const COMMA = 0x2c;
const MINUS = 0x2d;
const DOT = 0x2e;
const ZERO = 0x30;
const NINE = 0x39;
const COLON = 0x3a;
const LEFT_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const LOWER_E = 0x65;
const UPPER_E = 0x45;
const N = 0x6e;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;

const encoder = new TextEncoder();
const literals: ReadonlyMap<number | undefined, Uint8Array> = new Map(
  ["true", "false", "null"].map((word) => encoder.encode(word)).map((bytes) => [bytes[0], bytes]),
);

/** Escapes allowed after a backslash, other than `u`. */
const simpleEscapes: ReadonlySet<number | undefined> = new Set(encoder.encode('"\\/bfnrt'));

/**
 * One pass over `bytes` with an explicit container stack, so depth costs no call stack. When the
 * root is an object, its top-level members are appended to `members`.
 */
function scanOrThrow(
  bytes: Uint8Array,
  members: Member[],
  allowRepeated: ReadonlySet<string> | "all",
): Span {
  const length = bytes.length;
  const stack: number[] = [];
  let seen: Set<string> | undefined;
  let i = whitespace(bytes, 0);
  const start = i;
  // The member being read at depth one: its name and where its name and value begin.
  let name = "";
  let nameStart = 0;
  let valueStart = 0;

  const fail = (message: string, offset = i): never => {
    throw new JsonSyntaxError({
      message: offset >= length ? "unexpected end of JSON input" : message,
      offset,
    });
  };
  const expect = (byte: number, what: string) => {
    if (bytes[i] !== byte) fail(`expected ${what}`);
    i += 1;
  };
  const key = () => {
    if (bytes[i] !== QUOTE) fail("expected a member name");
    const keyStart = i;
    i = string(bytes, i, fail);
    const keyEnd = i;
    i = whitespace(bytes, i);
    expect(COLON, "':' after a member name");
    i = whitespace(bytes, i);
    if (stack.length === 1) {
      name = decodeString(bytes, { start: keyStart, end: keyEnd });
      if (allowRepeated !== "all") {
        // Most envelopes carry only a few members; use the spans already collected. Use a set
        // for larger objects so a line with many small keys still takes linear time.
        if (members.length === 8) seen = new Set(members.map((member) => member.name));
        let repeated = false;
        if (seen !== undefined) {
          repeated = seen.has(name);
          seen.add(name);
        } else repeated = hasMember(members, name);
        if (repeated && !allowRepeated.has(name))
          fail(`repeated member ${JSON.stringify(name)}`, keyStart);
      }
      nameStart = keyStart;
      valueStart = i;
    }
  };
  const open = (container: number) => {
    if (stack.length >= maxDepth) fail("JSON nesting limit exceeded");
    stack.push(container);
    i = whitespace(bytes, i + 1);
  };

  for (;;) {
    // Read one value at `i`, or open a container and continue with its first value.
    const byte = bytes[i];
    if (byte === LEFT_BRACE) {
      open(RIGHT_BRACE);
      if (bytes[i] === RIGHT_BRACE) {
        stack.pop();
        i += 1;
      } else {
        key();
        continue;
      }
    } else if (byte === LEFT_BRACKET) {
      open(RIGHT_BRACKET);
      if (bytes[i] === RIGHT_BRACKET) {
        stack.pop();
        i += 1;
      } else continue;
    } else if (byte === QUOTE) i = string(bytes, i, fail);
    else if (byte === MINUS || (byte !== undefined && byte >= ZERO && byte <= NINE))
      i = number(bytes, i, fail);
    else i = literal(bytes, i, fail);

    // A value just ended. Close every container that ends here, then move to the next value.
    for (;;) {
      if (stack.length === 1 && stack[0] === RIGHT_BRACE)
        members.push({
          name,
          start: nameStart,
          value: { start: valueStart, end: i },
        });
      const container = stack.at(-1);
      if (container === undefined) {
        const end = i;
        i = whitespace(bytes, i);
        if (i !== length) fail("expected one JSON value");
        return { start, end };
      }
      i = whitespace(bytes, i);
      if (bytes[i] === COMMA) {
        i = whitespace(bytes, i + 1);
        if (container === RIGHT_BRACE) key();
        break;
      }
      if (bytes[i] !== container)
        fail(container === RIGHT_BRACE ? "expected ',' or '}'" : "expected ',' or ']'");
      stack.pop();
      i += 1;
    }
  }
}

function hasMember(members: readonly Member[], name: string): boolean {
  for (const member of members) if (member.name === name) return true;
  return false;
}

function literal(
  bytes: Uint8Array,
  i: number,
  fail: (message: string, offset?: number) => never,
): number {
  const word = literals.get(bytes[i]);
  if (word === undefined) return fail("expected a JSON value", i);
  word.forEach((expected, k) => {
    if (bytes[i + k] !== expected) fail("invalid literal", i + k);
  });
  return i + word.length;
}

function whitespace(bytes: Uint8Array, i: number): number {
  for (;;) {
    const byte = bytes[i];
    if (byte !== SPACE && byte !== TAB && byte !== LF && byte !== CR) return i;
    i += 1;
  }
}

function digits(bytes: Uint8Array, i: number): number {
  for (;;) {
    const byte = bytes[i];
    if (byte === undefined || byte < ZERO || byte > NINE) return i;
    i += 1;
  }
}

/** Returns the offset after the number at `i`, following RFC 8259's grammar. */
function number(
  bytes: Uint8Array,
  i: number,
  fail: (message: string, offset?: number) => never,
): number {
  if (bytes[i] === MINUS) i += 1;
  if (bytes[i] === ZERO) i += 1;
  else {
    const end = digits(bytes, i);
    if (end === i) fail("invalid number", i);
    i = end;
  }
  if (bytes[i] === DOT) {
    const end = digits(bytes, i + 1);
    if (end === i + 1) fail("invalid number", end);
    i = end;
  }
  if (bytes[i] === LOWER_E || bytes[i] === UPPER_E) {
    i += 1;
    if (bytes[i] === PLUS || bytes[i] === MINUS) i += 1;
    const end = digits(bytes, i);
    if (end === i) fail("invalid number", i);
    i = end;
  }
  return i;
}

function hex(byte: number | undefined): boolean {
  return (
    byte !== undefined &&
    ((byte >= ZERO && byte <= NINE) ||
      (byte >= 0x41 && byte <= 0x46) ||
      (byte >= 0x61 && byte <= 0x66))
  );
}

function continuation(byte: number | undefined, low = 0x80, high = 0xbf): boolean {
  return byte !== undefined && byte >= low && byte <= high;
}

/** Returns the offset after the string whose opening quote is at `i`. */
function string(
  bytes: Uint8Array,
  i: number,
  fail: (message: string, offset?: number) => never,
): number {
  i += 1;
  for (;;) {
    const byte = bytes[i];
    if (byte === undefined) return fail("unterminated string", i);
    if (byte === QUOTE) return i + 1;
    if (byte < SPACE) fail("invalid control character in string", i);
    if (byte === BACKSLASH) {
      const width = escapeWidth(bytes, i);
      if (width === 0) fail("invalid escape", i + 1);
      i += width;
      continue;
    }
    if (byte < 0x80) {
      i += 1;
      continue;
    }
    const width = utf8Width(bytes, i);
    if (width === 0) fail("invalid UTF-8 in string", i);
    i += width;
  }
}

/** The length of the escape whose backslash is at `i`, or 0 when it is invalid. */
function escapeWidth(bytes: Uint8Array, i: number): number {
  const escape = bytes[i + 1];
  if (escape !== 0x75) return simpleEscapes.has(escape) ? 2 : 0;
  return hex(bytes[i + 2]) && hex(bytes[i + 3]) && hex(bytes[i + 4]) && hex(bytes[i + 5]) ? 6 : 0;
}

/** The length of the well-formed UTF-8 sequence at `i` (Unicode table 3-7), or 0. */
function utf8Width(bytes: Uint8Array, i: number): number {
  const byte = bytes[i] ?? 0;
  const next = bytes[i + 1];
  let width = 0;
  if (byte >= 0xc2 && byte <= 0xdf) width = continuation(next) ? 2 : 0;
  else if (byte === 0xe0) width = continuation(next, 0xa0) ? 3 : 0;
  else if (byte === 0xed) width = continuation(next, 0x80, 0x9f) ? 3 : 0;
  else if (byte >= 0xe1 && byte <= 0xef) width = continuation(next) ? 3 : 0;
  else if (byte === 0xf0) width = continuation(next, 0x90) ? 4 : 0;
  else if (byte === 0xf4) width = continuation(next, 0x80, 0x8f) ? 4 : 0;
  else if (byte >= 0xf1 && byte <= 0xf3) width = continuation(next) ? 4 : 0;
  for (let k = 2; k < width; k += 1) if (!continuation(bytes[i + k])) return 0;
  return width;
}

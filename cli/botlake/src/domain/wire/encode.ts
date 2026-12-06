/**
 * JSON written the way Go's `encoding/json` writes it, so frames the supervisor builds itself
 * match Go byte for byte: compact, HTML-escaped strings, map keys sorted, struct fields in order.
 */

/** A Go struct: fields in declaration order. Undefined fields are omitted, like `omitempty`. */
export class Struct {
  constructor(readonly fields: Readonly<Record<string, GoJson | undefined>>) {}
}

/**
 * A value to encode. Bytes are JSON forwarded as received, never re-encoded. Plain objects are Go
 * maps: keys sorted bytewise, as Go sorts map keys.
 */
export type GoJson =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | Struct
  | readonly GoJson[]
  | { readonly [key: string]: GoJson };

const encoder = new TextEncoder();

/** One value followed by a newline, as `json.Encoder.Encode` writes it. */
export function encodeLine(value: GoJson): Uint8Array {
  const parts: (string | Uint8Array)[] = [];
  write(value, parts);
  parts.push("\n");
  return concat(parts);
}

/** One value without a newline, as `json.Marshal` returns it. */
export function encodeValue(value: GoJson): Uint8Array {
  const parts: (string | Uint8Array)[] = [];
  write(value, parts);
  return concat(parts);
}

const shortEscapes: ReadonlyMap<number, string> = new Map([
  [0x22, '\\"'],
  [0x5c, "\\\\"],
  [0x0a, "\\n"],
  [0x0d, "\\r"],
  [0x09, "\\t"],
  [0x08, "\\b"],
  [0x0c, "\\f"],
]);

/** Code points Go writes as `\\u` escapes besides other control characters: HTML and JS line breaks. */
const unicodeEscapes: ReadonlySet<number> = new Set([0x3c, 0x3e, 0x26, 0x2028, 0x2029]);

/** A string as Go quotes it, including its HTML escaping. */
export function quote(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const short = shortEscapes.get(code);
    if (short !== undefined) out += short;
    else if (code < 0x20 || unicodeEscapes.has(code))
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    // Go decodes a lone surrogate escape to the replacement character, then writes it as is.
    else if (code >= 0xd800 && code <= 0xdfff) out += "\uFFFD";
    else out += char;
  }
  return `${out}"`;
}

function write(value: GoJson, parts: (string | Uint8Array)[]): void {
  if (value === null) parts.push("null");
  else if (typeof value === "boolean") parts.push(value ? "true" : "false");
  else if (typeof value === "number") {
    // Go formats floats differently from JavaScript; only integers are written here.
    if (!Number.isSafeInteger(value)) throw new RangeError(`cannot encode ${value} as Go would`);
    parts.push(String(value));
  } else if (typeof value === "string") parts.push(quote(value));
  else if (value instanceof Uint8Array) parts.push(value);
  else if (value instanceof Struct)
    members(
      Object.entries(value.fields).filter(
        (entry): entry is [string, GoJson] => entry[1] !== undefined,
      ),
      parts,
    );
  else if (isArray(value)) {
    parts.push("[");
    value.forEach((item, index) => {
      if (index > 0) parts.push(",");
      write(item, parts);
    });
    parts.push("]");
  } else
    members(
      Object.entries(value).toSorted(([a], [b]) => compareBytes(a, b)),
      parts,
    );
}

function isArray(value: GoJson): value is readonly GoJson[] {
  return Array.isArray(value);
}

function members(
  entries: readonly (readonly [string, GoJson])[],
  parts: (string | Uint8Array)[],
): void {
  parts.push("{");
  entries.forEach(([key, item], index) => {
    parts.push(`${index > 0 ? "," : ""}${quote(key)}:`);
    write(item, parts);
  });
  parts.push("}");
}

/** Go compares strings by their UTF-8 bytes; UTF-16 order differs above U+FFFF. */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(encoder.encode(a), encoder.encode(b));
}

export function concat(parts: readonly (string | Uint8Array)[]): Uint8Array {
  const chunks = parts.map((part) => (typeof part === "string" ? encoder.encode(part) : part));
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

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

/** JSON's built-in quoter plus Go's HTML/line-break escaping and lone-surrogate replacement. */
export function quote(value: string): string {
  return JSON.stringify(value.toWellFormed()).replaceAll(
    /[<>&\u2028\u2029]/gu,
    // oxlint-disable-next-line unicorn/prefer-code-point -- each match is exactly one BMP code unit.
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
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
export function compareBytes(a: string, b: string): number {
  return Buffer.compare(encoder.encode(a), encoder.encode(b));
}

export function concat(parts: readonly (string | Uint8Array)[]): Uint8Array {
  // Encode into the final frame, rather than allocating a byte array for every key and separator.
  const size = parts.reduce(
    (n, part) => n + (typeof part === "string" ? Buffer.byteLength(part) : part.byteLength),
    0,
  );
  const out = Buffer.allocUnsafe(size);
  let offset = 0;
  for (const part of parts) {
    if (typeof part === "string") offset += out.write(part, offset);
    else {
      out.set(part, offset);
      offset += part.byteLength;
    }
  }
  return out;
}

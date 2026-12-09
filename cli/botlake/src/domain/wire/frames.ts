import * as Schema from "effect/Schema";

/** Only an entire member can be forwarded; authored nested values are ordinary JSON. */
export type FrameValue = Schema.Json | Uint8Array;
const utf8 = new TextEncoder();

const encodeJson = Schema.encodeSync(Schema.Json);

export function encodeValue(value: Schema.Json): Uint8Array {
  return utf8.encode(JSON.stringify(encodeJson(value)));
}

export function encodeLine(value: Schema.Json): Uint8Array {
  return jsonLine(encodeJson(value));
}

export function jsonLine(value: Schema.Json): Uint8Array {
  return utf8.encode(`${JSON.stringify(value)}\n`);
}

/** Appends the single forwarded member to an already schema-encoded frame object. */
export function spliceFrame(
  frame: object,
  member: "result" | "error",
  value: Uint8Array,
): Uint8Array {
  const head = JSON.stringify(frame);
  return concat([`${head.slice(0, -1)},"${member}":`, value, "}\n"]);
}

/** Joins small strings and existing spans without decoding or copying the spans in between. */
export function concat(parts: readonly (string | Uint8Array)[]): Uint8Array {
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

export function text(value: Uint8Array): string {
  return decoder.decode(value);
}

/** A seeded generator in [0, 1), so a failing property run can be replayed. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function parses(input: string): boolean {
  try {
    JSON.parse(input);
    return true;
  } catch {
    return false;
  }
}

/** Number tokens, valid and not, that rounding or a lax grammar would get wrong. */
export const numbers = [
  "0",
  "-0",
  "1e2",
  "1E+2",
  "1e-2",
  "0.5",
  "-0.0e0",
  "9007199254740993",
  "-9007199254740993",
  "123456789012345678901234567890",
  "1.7976931348623157e309",
  "01",
  "-",
  "1.",
  ".5",
  "1e",
  "1e+",
  "+1",
  "0x1",
  "1.5e3.2",
  "Infinity",
  "NaN",
  "--1",
  "0e",
  "00",
];

/** A random JSON text with random whitespace, escapes, non-ASCII text and duplicate names. */
export function generate(next: () => number, depth: number): string {
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(next() * items.length)];
    if (item === undefined) throw new Error("pick from an empty list");
    return item;
  };
  const space = () => pick(["", "", " ", "\n", "\t", "\r\n "]);
  const kind = depth > 4 ? Math.floor(next() * 3) : Math.floor(next() * 5);
  if (kind === 0) return pick(numbers.filter((token) => parses(token)));
  if (kind === 1) return pick(["true", "false", "null"]);
  if (kind === 2) return stringToken(next);
  const items = Array.from(
    { length: Math.floor(next() * 4) },
    () => `${space()}${generate(next, depth + 1)}${space()}`,
  );
  if (kind === 3) return `[${items.join(",")}]`;
  return `{${items.map((item) => `${space()}${pick(names)}${space()}:${item}`).join(",")}}`;
}

const names = [
  '"a"',
  '"workspace"',
  '"w\\u006frkspace"',
  '"\\u00e9"',
  '"é"',
  '"😀"',
  '"\\ud83d\\ude00"',
  '""',
];

function stringToken(next: () => number): string {
  const parts = [
    "a",
    " ",
    "é",
    "😀",
    "ﬀ",
    "\\n",
    "\\\\",
    '\\"',
    "\\/",
    "\\u0000",
    "\\u00e9",
    "\\ud800",
    "<&>",
    "\u007F",
  ];
  return `"${Array.from({ length: Math.floor(next() * 6) }, () => parts[Math.floor(next() * parts.length)]).join("")}"`;
}

export const lossless = String.raw`[9007199254740993,1e400, 1.0,-0, {"repeat":"\u0061","repeat":"\"<&>\/"}]`;

type FlagKinds = Readonly<Record<string, "string" | "boolean">>;
type FlagValues<K extends FlagKinds> = {
  [N in keyof K]?: K[N] extends "string" ? string : boolean;
};

/** Go flag.FlagSet: parsing ends at the first positional or `--`, never permutes arguments. */
export function parseFlags<const K extends FlagKinds>(
  args: string[],
  kinds: K,
): {
  values: FlagValues<K>;
  rest: string[];
  help: boolean;
};
export function parseFlags(args: string[], kinds: FlagKinds) {
  const values: Record<string, string | boolean> = {};
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined || !arg.startsWith("-") || arg === "-") break;
    i++;
    if (arg === "--") break;
    const flag = arg.slice(arg.startsWith("--") ? 2 : 1);
    if (flag.startsWith("-") || flag.startsWith("=")) throw new Error(`bad flag syntax: ${arg}`);
    const equals = flag.indexOf("=");
    const name = equals === -1 ? flag : flag.slice(0, equals);
    const inline = equals === -1 ? undefined : flag.slice(equals + 1);
    if (!Object.hasOwn(kinds, name)) {
      if (name === "help" || name === "h") return { values, rest: args.slice(i), help: true };
      throw new Error(`flag provided but not defined: -${name}`);
    }
    if (kinds[name] === "string") {
      const value = inline ?? args[i++];
      if (value === undefined) throw new Error(`flag needs an argument: -${name}`);
      values[name] = value;
    } else if (inline === undefined || ["1", "t", "T", "true", "TRUE", "True"].includes(inline)) {
      values[name] = true;
    } else if (["0", "f", "F", "false", "FALSE", "False"].includes(inline)) {
      values[name] = false;
    } else {
      throw new Error(`invalid boolean value ${quoteArg(inline)} for -${name}: parse error`);
    }
  }
  return { values, rest: args.slice(i), help: false };
}

/** strconv.Quote, used by the flag parser (not JSON string escaping). */
function quoteArg(value: string): string {
  const escapes: Readonly<Record<string, string>> = {
    '"': '\\"',
    "\\": "\\\\",
    "\u0007": "\\a",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
    "\v": "\\v",
  };
  let out = '"';
  for (const char of value) {
    const escape = escapes[char];
    if (escape !== undefined) out += escape;
    else if (/^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u.test(char)) out += char;
    else {
      const cp = char.codePointAt(0) ?? 0;
      if (cp < 32 || cp === 127) out += `\\x${cp.toString(16).padStart(2, "0")}`;
      else if (cp < 65536) out += `\\u${cp.toString(16).padStart(4, "0")}`;
      else out += `\\U${cp.toString(16).padStart(8, "0")}`;
    }
  }
  return `${out}"`;
}

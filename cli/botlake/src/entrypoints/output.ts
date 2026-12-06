import { isatty } from "node:tty";

import * as Result from "effect/Result";

import { decodeObject } from "../domain/wire/decode.ts";
import { encodeValue } from "../domain/wire/encode.ts";
import { decodeString, isNull, isString, scan, slice } from "../domain/wire/json.ts";

const utf8 = new TextDecoder();

interface ErrorFields {
  readonly code: string;
  readonly message: string;
  readonly details: Uint8Array | undefined;
}

class Failure extends Error {
  constructor(
    readonly raw: Uint8Array,
    readonly fields: ErrorFields | undefined,
    cause?: unknown,
  ) {
    super(fields?.message ?? utf8.decode(raw), { cause });
  }
}

export function asFailure(error: unknown): Failure {
  if (error instanceof Failure) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new Failure(
    encodeValue({ type: "local", code: "cli", message, details: null }),
    { code: "cli", message, details: undefined },
    error,
  );
}

/** Presents a local CLI or supervisor error. The dispatcher owns the exit code. */
export function printFailure(
  error: unknown,
  write: (chunk: string | Uint8Array) => void = (chunk) => process.stderr.write(chunk),
): void {
  const { raw, fields } = asFailure(error);
  const mode = process.env["BL_ERROR_FORMAT"];
  const tty = isatty(2);
  if (mode === "json" || fields === undefined) {
    write(raw);
    write("\n");
    return;
  }

  const pretty = mode === "pretty" || ((mode === undefined || mode === "") && tty);
  const prefix = fields.code === "" ? "error" : `error [${fields.code}]`;
  const colored = pretty && tty && process.env["NO_COLOR"] === undefined;
  write(`${colored ? `\u001B[1;31m${prefix}\u001B[0m` : prefix}: ${fields.message}\n`);
  if (fields.details !== undefined) {
    if (pretty) write(indentJSON(fields.details, 1));
    else write(fields.details);
    write("\n");
  }
}

/** A unary reply read as Go's `json.Unmarshal` reads it: names match case-insensitively. */
export interface Reply {
  readonly ok: boolean;
  readonly result: Uint8Array | undefined;
  /** Empty when absent. */
  readonly error: Uint8Array;
  readonly contentType: string;
  readonly diagnostics: string;
}

export function readReply(bytes: Uint8Array): Reply {
  const { members, value } = Result.getOrThrow(scan(bytes));
  if (members === undefined && !isNull(bytes, value)) throw new Error("json: expected an object");
  let ok = false;
  let result: Uint8Array | undefined;
  let error: Uint8Array = new Uint8Array(0);
  let contentType = "";
  let diagnostics = "";
  for (const member of members ?? []) {
    const span = member.value;
    const name = member.name.toUpperCase();
    switch (name) {
      case "RESULT":
        result = slice(bytes, span);
        break;
      case "ERROR":
        error = slice(bytes, span);
        break;
      case "OK": {
        if (isNull(bytes, span)) break;
        const flag = utf8.decode(slice(bytes, span));
        if (flag !== "true" && flag !== "false")
          throw new Error('json: field "ok" must be a boolean');
        ok = flag === "true";
        break;
      }
      case "CONTENT_TYPE":
      case "DIAGNOSTICS": {
        if (isNull(bytes, span)) break;
        if (!isString(bytes, span))
          throw new Error(`json: field ${JSON.stringify(member.name)} must be a string`);
        const text = decodeString(bytes, span);
        if (name === "CONTENT_TYPE") contentType = text;
        else diagnostics = text;
        break;
      }
    }
  }
  return { ok, result, error, contentType, diagnostics };
}

/**
 * Go's strict `decode` of a `{ok, result, error}` frame: exactly one object with no other members.
 * Names match exactly and may not repeat (a recorded divergence).
 */
export function readStrictReply(bytes: Uint8Array): Pick<Reply, "ok" | "result" | "error"> {
  const frame = Result.getOrThrow(
    decodeObject(bytes, { ok: "boolean", result: "raw", error: "raw" }),
  );
  return { ok: frame.ok, result: frame.result, error: frame.error ?? new Uint8Array(0) };
}

/** The error a failed reply carries, printed as the supervisor sent it. */
export function replyFailure(error: Uint8Array): Failure {
  return new Failure(error, readErrorFields(error));
}

/**
 * Go's `cliFailure(err, true)` and `renderError(raw, true)`: whatever `BL_ERROR_FORMAT` says, the
 * error is printed as its raw JSON, which is what `printFailure` does for unparsed fields.
 */
export function jsonFailure(error: unknown): Failure {
  const { raw } = asFailure(error);
  return new Failure(raw, undefined, error);
}

/** Go's `renderResult(raw, "", true)`: the result's own bytes, whatever the terminal. */
export function printJsonResult(raw: Uint8Array | undefined): void {
  if (raw === undefined || Result.isFailure(scan(raw))) throw new Error("malformed result");
  process.stdout.write(raw);
  process.stdout.write("\n");
}

/** Reads the complete unary response (not a line) and writes its diagnostics and result. */
export function printReply(bytes: Uint8Array): void {
  const { ok, result, error, contentType, diagnostics } = readReply(bytes);
  if (diagnostics !== "") process.stderr.write(diagnostics);
  if (!ok) throw replyFailure(error);
  if (result === undefined) throw new Error("malformed result");
  printResult(result, contentType);
}

function printResult(raw: Uint8Array, contentType: string): void {
  if (contentType !== "" && contentType !== "text/plain") {
    throw new Error(`unsupported result content type: ${contentType}`);
  }
  if (contentType === "text/plain" || process.stdout.isTTY) {
    const span = { start: 0, end: raw.length };
    if (isString(raw, span) || isNull(raw, span)) {
      process.stdout.write(isNull(raw, span) ? "\n" : `${decodeString(raw, span)}\n`);
      return;
    }
    if (contentType === "text/plain") throw new Error("text result is not a string");
    process.stdout.write(indentJSON(raw, 0));
  } else process.stdout.write(raw);
  process.stdout.write("\n");
}

function readErrorFields(raw: Uint8Array): ErrorFields | undefined {
  const parsed = scan(raw);
  if (Result.isFailure(parsed)) return undefined;
  const { members, value } = parsed.success;
  if (members === undefined && !isNull(raw, value)) return undefined;
  let code = "";
  let message = "";
  let details: Uint8Array | undefined;
  for (const member of members ?? []) {
    const name = member.name.toUpperCase();
    const span = member.value;
    if (name === "DETAILS") details = isNull(raw, span) ? undefined : slice(raw, span);
    if (name !== "CODE" && name !== "MESSAGE") continue;
    if (isNull(raw, span)) continue;
    if (!isString(raw, span)) return undefined;
    const text = decodeString(raw, span);
    if (name === "CODE") code = text;
    else message = text;
  }
  return { code, message, details };
}

/** Indent a validated value without changing any token, including number and escape spellings. */
export function indentJSON(raw: Uint8Array, depth = 0): string {
  const parts = ["  ".repeat(depth)];
  let previous = "";
  for (const [token] of utf8
    .decode(raw)
    .matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^ \t\r\n{}[\],:"]+/gu)) {
    if (token === "}" || token === "]") {
      depth -= 1;
      if (previous !== "{" && previous !== "[") parts.push("\n", "  ".repeat(depth));
    } else if (previous === "{" || previous === "[" || previous === ",") {
      parts.push("\n", "  ".repeat(depth));
    } else if (previous === ":") parts.push(" ");
    if (token === "{" || token === "[") depth += 1;
    parts.push(token);
    previous = token;
  }
  return parts.join("");
}

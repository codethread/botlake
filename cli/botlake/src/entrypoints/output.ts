import * as Result from "effect/Result";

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
export function printFailure(error: unknown): void {
  const { raw, fields } = asFailure(error);
  const mode = process.env["BL_ERROR_FORMAT"];
  const tty = process.stderr.isTTY;
  if (mode === "json" || fields === undefined) {
    process.stderr.write(raw);
    process.stderr.write("\n");
    return;
  }

  const pretty = mode === "pretty" || ((mode === undefined || mode === "") && tty);
  const prefix = fields.code === "" ? "error" : `error [${fields.code}]`;
  const colored = pretty && tty && process.env["NO_COLOR"] === undefined;
  process.stderr.write(
    `${colored ? `\u001B[1;31m${prefix}\u001B[0m` : prefix}: ${fields.message}\n`,
  );
  if (fields.details !== undefined) {
    if (pretty) process.stderr.write(indentJSON(fields.details, 1));
    else process.stderr.write(fields.details);
    process.stderr.write("\n");
  }
}

/** Reads the complete unary response (not a line) and writes its diagnostics and result. */
export function printReply(bytes: Uint8Array): void {
  const { members, value } = Result.getOrThrow(scan(bytes));
  if (members === undefined && !isNull(bytes, value)) throw new Error("json: expected an object");
  let ok = false;
  let result: Uint8Array | undefined;
  let failure: Uint8Array = new Uint8Array(0);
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
        failure = slice(bytes, span);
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

  if (diagnostics !== "") process.stderr.write(diagnostics);
  if (!ok) throw new Failure(failure, readErrorFields(failure));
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

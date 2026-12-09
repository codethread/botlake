import { isatty } from "node:tty";

import * as Config from "effect/Config";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeUnary } from "../domain/wire/client.ts";
import { decoder, Raw } from "../domain/wire/envelope.ts";
import { encodeValue } from "../domain/wire/frames.ts";
import { decodeString, isNull, isString } from "../domain/wire/raw-json.ts";
import { errorFormatConfig, noColorConfig, readConfig } from "./config.ts";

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
  // A ConfigError is not an Error; its cause carries the bare message.
  const message =
    error instanceof Config.ConfigError
      ? error.cause.message
      : error instanceof Error
        ? error.message
        : String(error);
  return new Failure(
    encodeValue({ type: "local", code: "cli", message, details: null }),
    { code: "cli", message, details: undefined },
    error,
  );
}

export const audienceWarning =
  "warning: BL_AUDIENCE is set at lake startup; it is session-scoped, not a lake default, and will be removed from managed agent launches\n";

/** Reporting must not fail, so a malformed format reports itself in the default one. */
const reportingFormat = errorFormatConfig.pipe(Config.orElse(() => Config.succeed("" as const)));

/** Presents a local CLI or supervisor error. The dispatcher owns the exit code. */
export function printFailure(
  error: unknown,
  write: (chunk: string | Uint8Array) => void = (chunk) => process.stderr.write(chunk),
): void {
  const { raw, fields } = asFailure(error);
  const format = readConfig(reportingFormat);
  const tty = isatty(2);
  if (format === "json" || fields === undefined) {
    write(raw);
    write("\n");
    return;
  }

  const pretty = format === "pretty" || (format === "" && tty);
  const prefix = fields.code === "" ? "error" : `error [${fields.code}]`;
  const colored = pretty && tty && !readConfig(noColorConfig);
  write(`${colored ? `\u001B[1;31m${prefix}\u001B[0m` : prefix}: ${fields.message}\n`);
  if (fields.details !== undefined) {
    if (pretty) write(indentJSON(fields.details, 1));
    else write(fields.details);
    write("\n");
  }
}

/** Read a complete unary supervisor reply; names are exact. */
export function readReply(bytes: Uint8Array) {
  return Result.getOrThrow(decodeUnary(bytes));
}

const readFailure = decoder(
  Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    details: Schema.optionalKey(Raw),
  }),
  { details: "raw" },
);

/** The error a failed reply carries, printed as the supervisor sent it. */
export function replyFailure(error: Uint8Array | undefined): Failure {
  if (error === undefined) throw new Error("failed reply did not contain an error");
  const decoded = readFailure(error);
  if (Result.isFailure(decoded)) return new Failure(error, undefined);
  const { code = "", message = "", details } = decoded.success;
  return new Failure(error, {
    code,
    message,
    details:
      details !== undefined && !isNull(details, { start: 0, end: details.length })
        ? details
        : undefined,
  });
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
  if (raw === undefined) throw new Error("malformed result");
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

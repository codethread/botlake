import { randomBytes } from "node:crypto";
import { Socket } from "node:net";
import { join } from "node:path";
import { getSystemErrorMessage } from "node:util";

import * as Result from "effect/Result";

import { encodeRequest } from "../domain/wire/client.ts";
import { decodeObject } from "../domain/wire/decode.ts";
import type { GoJson } from "../domain/wire/encode.ts";
import { asFailure, printReply, readStrictReply, replyFailure } from "./output.ts";
import { callerCwd } from "./workspace.ts";

const connectTimeout = 1_000;
const requestTimeout = 30_000;
const installTimeout = 120_000;
const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Sends one admin request to the supervisor and prints its unary reply. */
export async function relay(
  operation: string,
  workspace = "",
  payload: GoJson = null,
): Promise<void> {
  try {
    printReply(await call(operation, workspace, payload));
  } catch (error) {
    throw asFailure(error);
  }
}

/** Go's `Dial`: one request, then every byte of the response until the supervisor closes. */
export async function call(
  operation: string,
  workspace = "",
  payload: GoJson = null,
  cwd = callerCwd(),
): Promise<Uint8Array> {
  const request = encodeRequest({
    operation,
    workspace,
    cwd,
    requestId: Array.from(randomBytes(26), (byte) => base32.charAt(byte % 32)).join(""),
    payload,
  });
  const timeout = requestTimeout + (operation === "lake-install-start" ? installTimeout : 0);
  return exchange(socketPath(), request, timeout);
}

/**
 * The member path `lake-resolve` selects from `cwd`. Go decodes the whole reply, `Member` result
 * included, strictly before looking at `ok`.
 */
export async function resolveLake(workspace: string, cwd: string): Promise<string> {
  const reply = readStrictReply(await call("lake-resolve", workspace, null, cwd));
  const member = Result.getOrThrow(
    decodeObject(reply.result ?? new TextEncoder().encode("null"), {
      path: "string",
      name: "string",
      coreVersion: "string",
      lakeWireVersion: "integer",
    }),
  );
  if (!reply.ok) throw replyFailure(reply.error);
  return member.path;
}

/** The supervisor home: BL_HOME, else ~/.botlake. */
export function botlakeHome(): string {
  const home = process.env["BL_HOME"];
  if (home !== undefined && home !== "") return home;
  const userHome = process.env["HOME"];
  if (userHome === undefined || userHome === "") throw new Error("$HOME is not defined");
  return join(userHome, ".botlake");
}

export function socketPath(): string {
  return join(botlakeHome(), "botlake.sock");
}

async function exchange(path: string, request: Uint8Array, timeout: number): Promise<Uint8Array> {
  const socket = new Socket({ allowHalfOpen: true });
  const chunks: Buffer[] = [];
  let connected = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("i/o timeout"));
      }, connectTimeout);
      socket.on("error", reject);
      socket.once("close", () => {
        reject(new Error("socket closed before end of response"));
      });
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      socket.once("end", () => {
        resolve(Buffer.concat(chunks));
      });
      socket.once("connect", () => {
        connected = true;
        clearTimeout(timer);
        let written = false;
        timer = setTimeout(() => {
          const local = process.platform === "linux" ? "@" : "";
          reject(new Error(`${written ? "read" : "write"} unix ${local}->${path}: i/o timeout`));
        }, timeout);
        // The newline delimits the request. EOF on our write side would cancel the server's work.
        socket.write(request, () => {
          written = true;
        });
      });
      socket.connect(path);
    });
  } catch (error) {
    throw connected ? asFailure(error) : unreachable(path, error);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

function unreachable(path: string, cause: unknown): Error {
  const errno = cause instanceof Error && "errno" in cause ? cause.errno : undefined;
  const reason =
    typeof errno === "number" && errno < 0
      ? `connect: ${getSystemErrorMessage(errno)}`
      : cause instanceof Error
        ? cause.message
        : String(cause);
  return new Error(`Botlake is unreachable; run botlake start: dial unix ${path}: ${reason}`, {
    cause,
  });
}

import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getSystemErrorMessage } from "node:util";

import { makeNet } from "@effect/platform-bun/BunSocket";
import { Effect, Result, Schema } from "effect";
import * as Socket from "effect/socket/Socket";

import { loadNative } from "../adapters/native.ts";
import { encodeRequest } from "../domain/wire/client.ts";
import { decoder } from "../domain/wire/envelope.ts";
import { homeConfig, managedRunConfig, readConfig } from "./config.ts";
import { managedDefaultRefusal, servingHomeRefusal } from "./disruption-policy.ts";
import { asFailure, printReply, readReply, replyFailure } from "./output.ts";
import { callerCwd, socketPath } from "./workspace.ts";

const connectTimeout = 1_000;
const requestTimeout = 30_000;
const installTimeout = 120_000;
const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

class AdminSocketError extends Error {
  readonly _tag = "AdminSocketError";
}

const exchange = Effect.fn("admin.exchange")(function* (
  path: string,
  request: Uint8Array,
  timeout: number,
) {
  const socket = yield* makeNet({ path, allowHalfOpen: true, openTimeout: connectTimeout });
  const pull = yield* Socket.readerBytes(socket).pipe(
    Effect.mapError(({ reason }) =>
      unreachable(
        path,
        reason instanceof Socket.SocketOpenError && reason.kind === "Timeout"
          ? new Error("i/o timeout")
          : "cause" in reason
            ? reason.cause
            : reason,
      ),
    ),
  );
  // Keep the writer in the same scope as the reader. Closing it earlier would send a FIN.
  const writer = yield* socket.writer;
  let written = false;
  return yield* Effect.gen(function* () {
    yield* writer.write(request);
    written = true;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = yield* Effect.result(pull);
      if (Result.isSuccess(next)) {
        for (const chunk of next.success) chunks.push(chunk);
      } else if (
        next.failure.reason instanceof Socket.SocketCloseError &&
        next.failure.reason.code === 1000
      ) {
        return Buffer.concat(chunks);
      } else {
        return yield* next.failure;
      }
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => {
        const local = process.platform === "linux" ? "@" : "";
        return writer
          .write(new Socket.CloseEvent())
          .pipe(
            Effect.andThen(
              Effect.fail(
                new AdminSocketError(
                  `${written ? "read" : "write"} unix ${local}->${path}: i/o timeout`,
                ),
              ),
            ),
          );
      },
    }),
  );
}, Effect.scoped);

/** Sends one admin request to the supervisor and prints its unary reply. */
export async function relay(
  operation: string,
  workspace = "",
  payload: Exclude<Schema.Json, null> = {},
): Promise<void> {
  try {
    printReply(await call(operation, workspace, payload));
  } catch (error) {
    throw asFailure(error);
  }
}

/** Check the responding home before any destructive operation; this is not a restart lock. */
export async function relayDisruption(
  operation: "stop" | "restart-host" | "lake-stop" | "lake-restart",
  allowDefaultHome: boolean,
  workspace = "",
  payload: Exclude<Schema.Json, null> = {},
): Promise<void> {
  const selected = readConfig(homeConfig);
  const path = socketPath(selected);
  const cwd = callerCwd();
  const reply = readReply(await send(path, "status", "", {}, cwd));
  if (!reply.ok) throw replyFailure(reply.error);
  const { home } = Result.getOrThrow(readStatusHome(reply.result));
  if (home !== undefined && !isAbsolute(home)) {
    throw new Error("Refusing to stop or restart: status reported a non-absolute supervisor home.");
  }
  const selectedHome = await realpath(selected);
  const addressRefusal = servingHomeRefusal({
    selectedHome,
    servingHome: home === undefined ? undefined : await realpath(home),
    allowDefaultHome,
  });
  if (addressRefusal !== undefined) throw new Error(addressRefusal);
  if (!allowDefaultHome && readConfig(managedRunConfig)) {
    const defaultRefusal = managedDefaultRefusal(selectedHome, await accountDefaultHome());
    if (defaultRefusal !== undefined) throw new Error(defaultRefusal);
  }
  printReply(await send(path, operation, workspace, payload, cwd));
}

/** Go's `Dial`: one request, then every byte of the response until the supervisor closes. */
export function call(
  operation: string,
  workspace = "",
  payload: Exclude<Schema.Json, null> = {},
  cwd = callerCwd(),
): Promise<Uint8Array> {
  return send(socketPath(), operation, workspace, payload, cwd);
}

const readStatusHome = decoder(
  Schema.StructWithRest(Schema.Struct({ home: Schema.optionalKey(Schema.String) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);

async function accountDefaultHome(): Promise<string | undefined> {
  // Bun's node:os.userInfo().homedir uses the caller's HOME; use the OS account record instead.
  const path = join(loadNative().accountHome(), ".botlake");
  try {
    return await realpath(path);
  } catch (error) {
    // A non-existent default directory cannot be the serving home of a live supervisor.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function send(
  path: string,
  operation: string,
  workspace: string,
  payload: Exclude<Schema.Json, null>,
  cwd: string,
): Promise<Uint8Array> {
  const request = encodeRequest({
    operation,
    workspace,
    cwd,
    requestId: Array.from(randomBytes(26), (byte) => base32.charAt(byte % 32)).join(""),
    payload,
  });
  const timeout = requestTimeout + (operation === "lake-install-start" ? installTimeout : 0);
  return Effect.runPromise(exchange(path, request, timeout));
}

const readMember = decoder(
  Schema.Struct({
    path: Schema.String,
    name: Schema.String,
    coreVersion: Schema.String,
    lakeWireVersion: Schema.Int,
  }),
);

/** The member path `lake-resolve` selects from `cwd`. */
export async function resolveLake(workspace: string, cwd: string): Promise<string> {
  const reply = readReply(await call("lake-resolve", workspace, {}, cwd));
  if (!reply.ok) throw replyFailure(reply.error);
  return Result.getOrThrow(readMember(reply.result)).path;
}

function unreachable(path: string, cause: unknown): AdminSocketError {
  const errno = cause instanceof Error && "errno" in cause ? cause.errno : undefined;
  const reason =
    typeof errno === "number" && errno < 0
      ? `connect: ${getSystemErrorMessage(errno)}`
      : cause instanceof Error
        ? cause.message
        : String(cause);
  return new AdminSocketError(
    `Botlake is unreachable; run botlake start: dial unix ${path}: ${reason}`,
    {
      cause,
    },
  );
}

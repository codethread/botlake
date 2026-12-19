import { Worker } from "node:worker_threads";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schema from "effect/Schema";

import { Fault } from "../core/json.ts";
import { failureValue, runLakeEffect } from "./effect-bridge.ts";
import {
  decodeInvocation,
  decodePoolControl,
  decodeWorkerReply,
  failure,
  readPoolEnvelope,
  requestLimit,
  type WorkerRequest,
} from "./protocol.ts";
import { parseWorkspaceInfo, type WorkspaceInfo, coreVersion } from "./workspace-config.ts";

interface Member {
  readonly worker: Worker;
  readonly ready: Deferred.Deferred<WorkspaceInfo, unknown>;
  readonly stopped: Deferred.Deferred<void, unknown>;
  closing: boolean;
  wasReady: boolean;
}
interface Connection {
  readonly decoder: TextDecoder;
  input: string;
  inputBytes: number;
  handled: boolean;
  closed: boolean;
  pending?: { bytes: Uint8Array; offset: number; sent(): void };
  exchange?: Exchange;
}
interface Exchange {
  readonly dispatch: string;
  readonly member: Member;
  readonly client: Bun.Socket<Connection>;
}

const serve = Effect.fnUntraced(function* (socket: string, botlakeSocket: string) {
  const fibers = yield* FiberSet.make<void>();
  const run = yield* FiberSet.runtime(fibers)();
  const shutdown = Deferred.makeUnsafe<void>();
  const members = new Map<string, Member>();
  const exchanges = new Map<string, Exchange>();
  const host = { closing: false };
  const terminate = (member: Member) =>
    Effect.asVoid(Effect.tryPromise((_signal) => member.worker.terminate()));
  const signal = () => {
    Deferred.doneUnsafe(shutdown, Effect.void);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => process.on("SIGTERM", signal)),
    () =>
      Effect.sync(() => {
        process.off("SIGTERM", signal);
      }),
  );

  const listener = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen<Connection>({
        unix: socket,
        socket: {
          open(client) {
            client.data = {
              decoder: new TextDecoder(),
              input: "",
              inputBytes: 0,
              handled: false,
              closed: false,
            };
            client.timeout(10);
          },
          data(client, bytes) {
            const data = client.data;
            if (data.handled) return;
            data.inputBytes += bytes.byteLength;
            if (data.inputBytes > requestLimit) {
              client.terminate();
              return;
            }
            data.input += data.decoder.decode(bytes, { stream: true });
            const newline = data.input.indexOf("\n");
            if (newline < 0) return;
            data.handled = true;
            client.timeout(0);
            const line = data.input.slice(0, newline);
            data.input = "";
            run(
              handle(client, line).pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() => {
                    if (!data.closed)
                      reply(client, { ok: false, error: failure(failureValue(cause), "host") });
                  }),
                ),
              ),
            );
          },
          drain: flush,
          timeout(client) {
            client.terminate();
          },
          error(client) {
            client.terminate();
          },
          close(client) {
            client.data.closed = true;
            const exchange = client.data.exchange;
            if (exchange === undefined) return;
            release(exchange);
            post(exchange.member, { kind: "cancel", dispatch: exchange.dispatch });
          },
        },
      }),
    ),
    (server) =>
      Effect.sync(() => {
        server.stop(true);
      }),
  );

  yield* Deferred.await(shutdown);
  host.closing = true;
  const outcomes = yield* Effect.forEach(
    [...members.keys()],
    (workspace) =>
      stop(workspace).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logError("Workspace shutdown failed", workspace, cause).pipe(Effect.as(false)),
        ),
      ),
    { concurrency: 4 },
  );
  listener.stop(true);
  return outcomes.every(Boolean) ? 0 : 1;

  function release(exchange: Exchange): void {
    exchanges.delete(exchange.dispatch);
    delete exchange.client.data.exchange;
  }

  function clearMember(member: Member): void {
    for (const exchange of exchanges.values()) {
      if (exchange.member !== member) continue;
      release(exchange);
      exchange.client.terminate();
    }
  }

  function handle(client: Bun.Socket<Connection>, line: string) {
    return Effect.gen(function* () {
      const envelope = yield* readPoolEnvelope(line);
      if (envelope.type === "/control") {
        const control = yield* decodePoolControl(envelope.body);
        if (control.action === "status") {
          reply(client, {
            ok: true,
            result: {
              pid: process.pid,
              coreVersion,
              memory: process.memoryUsage(),
              members: [...members.keys()],
            },
          });
          return;
        }
        const workspace = yield* Schema.decodeUnknownEffect(Schema.String)(control.workspace);
        if (control.action === "member-status" || control.action === "member-info") {
          const member = selected(workspace);
          const info = yield* Deferred.await(member.ready);
          if (selected(workspace) !== member) throw new Fault("member", "Workspace is not running");
          reply(client, {
            ok: true,
            result: control.action === "member-info" ? info : { ready: true },
          });
          return;
        }
        if (host.closing) throw new Fault("member", "Host is stopping");
        if (control.action === "stop" || (control.action === "restart" && members.has(workspace)))
          yield* stop(workspace);
        if (control.action === "start" || control.action === "restart")
          yield* start(workspace, control.env);
        reply(client, { ok: true, result: { ready: true } });
        return;
      }
      const request = yield* decodeInvocation(envelope.body);
      const member = selected(request.workspace);
      yield* Deferred.await(member.ready);
      if (client.data.closed) return;
      if (selected(request.workspace) !== member)
        throw new Fault("member", "Workspace is not running");
      const dispatch = crypto.randomUUID();
      const exchange = { dispatch, member, client };
      exchanges.set(dispatch, exchange);
      client.data.exchange = exchange;
      post(member, { kind: "invoke", dispatch, request });
    });
  }

  function selected(workspace: string): Member {
    const member = members.get(workspace);
    if (host.closing || member === undefined || member.closing)
      throw new Fault("member", "Workspace is not running");
    return member;
  }

  function start(workspace: string, env: Record<string, string>) {
    return Effect.gen(function* () {
      if (host.closing || members.has(workspace))
        throw new Fault("member", "Workspace is already running or host is stopping");
      const worker = new Worker(new URL("./worker.ts", import.meta.url), {
        workerData: { workspace, botlakeSocket, env },
      });
      const member: Member = {
        worker,
        ready: Deferred.makeUnsafe(),
        stopped: Deferred.makeUnsafe(),
        closing: false,
        wasReady: false,
      };
      members.set(workspace, member);
      const fail = (error: unknown) => {
        Deferred.doneUnsafe(member.ready, Effect.fail(error));
        Deferred.doneUnsafe(member.stopped, Effect.fail(error));
        clearMember(member);
      };
      worker.on("message", (raw: unknown) => {
        try {
          const message = decodeWorkerReply(raw);
          switch (message.kind) {
            case "ready": {
              const info = parseWorkspaceInfo(message.info);
              member.wasReady = true;
              Deferred.doneUnsafe(member.ready, Effect.succeed(info));
              break;
            }
            case "stopped":
              Deferred.doneUnsafe(
                member.stopped,
                message.error === null ? Effect.void : Effect.fail(asFault(message.error)),
              );
              break;
            case "fatal":
              fail(asFault(message.error));
              run(
                terminate(member).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("Worker termination failed", workspace, cause),
                  ),
                ),
              );
              break;
            case "frame": {
              const exchange = exchanges.get(message.dispatch);
              if (exchange?.member !== member) break;
              send(exchange.client, message.frame, () => {
                if (message.terminal) {
                  release(exchange);
                  exchange.client.end();
                } else {
                  post(member, { kind: "credit", dispatch: exchange.dispatch });
                }
              });
              break;
            }
          }
        } catch (error) {
          fail(error);
          run(
            terminate(member).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Worker termination failed", workspace, cause),
              ),
            ),
          );
        }
      });
      worker.on("error", fail);
      worker.on("exit", (code) => {
        fail(new Error(`Worker exited before replying: ${code}`));
        if (members.get(workspace) === member) members.delete(workspace);
        if (!host.closing && !member.closing && member.wasReady) run(recover(workspace, env));
      });
      const ready = Deferred.await(member.ready).pipe(
        Effect.timeoutOrElse({
          duration: 15_000,
          orElse: () => Effect.fail(new Fault("host", "Workspace startup timed out")),
        }),
      );
      yield* Effect.onError(ready, () =>
        Effect.sync(() => {
          member.closing = true;
        }).pipe(Effect.andThen(terminate(member).pipe(Effect.orDie))),
      );
    });
  }

  function recover(workspace: string, env: Record<string, string>) {
    return start(workspace, env).pipe(
      Effect.catchCause((cause) => Effect.logError("Workspace restart failed", workspace, cause)),
    );
  }

  function stop(workspace: string) {
    return Effect.suspend(() => {
      const member = members.get(workspace);
      if (member === undefined || member.closing)
        return Effect.fail(new Fault("member", "Workspace is not running"));
      member.closing = true;
      return Effect.sync(() => {
        post(member, { kind: "stop" });
      }).pipe(
        Effect.andThen(Deferred.await(member.stopped)),
        Effect.timeoutOrElse({
          duration: 5000,
          orElse: () => Effect.fail(new Fault("host", "Workspace shutdown timed out")),
        }),
        Effect.ensuring(terminate(member).pipe(Effect.orDie)),
      );
    });
  }
});

const socketPath = Schema.decodeUnknownSync(Schema.NonEmptyString);
process.exit(
  await runLakeEffect(Effect.scoped(serve(socketPath(Bun.argv[2]), socketPath(Bun.argv[3])))),
);

function send(client: Bun.Socket<Connection>, frame: string, sent: () => void): void {
  if (client.data.closed) return;
  if (client.data.pending !== undefined) throw new Error("Pool frame arrived without credit");
  client.data.pending = { bytes: new TextEncoder().encode(frame), offset: 0, sent };
  flush(client);
}

function flush(client: Bun.Socket<Connection>): void {
  const pending = client.data.pending;
  if (pending === undefined) return;
  const written = client.write(pending.bytes.subarray(pending.offset));
  if (written < 0) return;
  pending.offset += written;
  if (pending.offset < pending.bytes.byteLength) return;
  delete client.data.pending;
  pending.sent();
}

function reply(client: Bun.Socket<Connection>, value: object): void {
  send(client, `${JSON.stringify(value)}\n`, () => {
    client.end();
  });
}

function post(member: Member, request: WorkerRequest): void {
  member.worker.postMessage(request);
}

function asFault({ code, message, details }: ReturnType<typeof failure>): Fault {
  return new Fault(code, message, details);
}

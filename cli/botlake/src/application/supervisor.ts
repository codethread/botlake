/* oxlint-disable import/max-dependencies -- Effect is imported module by module, as the plan requires, and each counts. */
/**
 * The supervisor: one request line in, Go's frames out. Operations are a dispatch table over the
 * member interpreter, custody and the relay. Shutdown has one idempotent owner.
 */
import { isAbsolute, join } from "node:path";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  lakeInfo,
  lakeList,
  lakeStatus,
  member,
  memberResult,
  resolve,
  status,
  type Member,
} from "../domain/lake/registry.ts";
import {
  decodeLakeOptions,
  decodeRequest,
  errorFrame,
  frame,
  type Request,
} from "../domain/wire/client.ts";
import type { GoJson } from "../domain/wire/encode.ts";
import type { WorkspaceCustodies } from "../ports/workspace-custodies.ts";
import type { LakeHostPort } from "../ports/lake-host.ts";
import type { LakeTransport } from "../ports/lake-transport.ts";
import type { HandleRequest, Reply } from "../ports/listener.ts";
import { invoke } from "./invoke.ts";
import { withLogContext } from "./logging.ts";
import { makeMembers, type LifecycleRequest, type Settled } from "./members.ts";
import { CallerGone, writer, type Writer } from "./reply.ts";
import { countedTransport, defaultUpstreamLimit } from "./upstream-limit.ts";

export interface SupervisorOptions {
  readonly host: LakeHostPort;
  readonly transport: LakeTransport;
  readonly custody: WorkspaceCustodies;
  /** Go's `canonical`: absolute against the supervisor's directory, links followed, Go's errors. */
  readonly canonical: (path: string) => string;
  readonly facts: {
    readonly pid: number;
    readonly botlakeVersion: string;
    readonly supervisorBuildId: string;
  };
  readonly upstreamLimit?: number;
}

export interface Supervisor {
  readonly handle: HandleRequest;
  /** Completes once a caller has been told the supervisor is stopping. */
  readonly stopRequested: Effect.Effect<void>;
  /** Completes with the cause when an essential fiber fails. */
  readonly fatal: Effect.Effect<Cause.Cause<unknown>>;
  /**
   * Idempotent: refuse new starts and recovery, drain every lake in parallel while `process.*`
   * keeps answering, then stop custody. Closing sockets and the lock belongs to the caller.
   */
  readonly shutdown: Effect.Effect<void>;
  /** Members and their states, for a log line. */
  readonly describe: () => readonly object[];
}

/** Operations later work provides. They fail loudly rather than as unknown operations. */
const pending = new Set([
  "lake-install-start",
  "restart-host",
  "host-status",
  "env-add",
  "env-remove",
  "inspect",
]);

export const makeSupervisor = Effect.fnUntraced(function* (options: SupervisorOptions) {
  const { custody, canonical, facts } = options;
  const fatal = Deferred.makeUnsafe<Cause.Cause<unknown>>();
  const stopRequested = Deferred.makeUnsafe<void>();
  const members = yield* makeMembers({
    host: options.host,
    custody,
    fatal: (cause) => {
      Deferred.doneUnsafe(fatal, Effect.succeed(cause));
    },
  });
  const transport = countedTransport(
    options.transport,
    options.upstreamLimit ?? defaultUpstreamLimit,
  );
  const runPromise = Effect.runPromiseWith(yield* Effect.context());

  // An unresolvable path is an unknown workspace.
  const canonicalOrUndefined = (path: string) =>
    Result.getOrUndefined(Result.try(() => canonical(path)));
  const resolveMember = (target: string, cwd: string) =>
    resolve(members.registry(), target, cwd, canonicalOrUndefined);

  const shutdownDone = Deferred.makeUnsafe<void>();
  let shuttingDown = false;
  const shutdown = Effect.suspend(() => {
    if (shuttingDown) return Deferred.await(shutdownDone);
    shuttingDown = true;
    return Effect.gen(function* () {
      yield* Effect.logInfo("supervisor stopping");
      members.beginShutdown();
      yield* members.locked(members.stopAll);
      yield* custody.shutdown;
      yield* Effect.logInfo("lakes drained and custody stopped");
    }).pipe(Effect.ensuring(Deferred.done(shutdownDone, Exit.void)));
  });

  const dispatch = Effect.fnUntraced(function* (line: Uint8Array, reply: Reply) {
    const write = writer(reply);
    const decoded = decodeRequest(line);
    if (Result.isFailure(decoded)) return yield* write(errorFrame(decoded.failure.message));
    const request = decoded.success;
    yield* operate(request, reply, write).pipe(withLogContext({ request_id: request.requestId }));
  });

  const operate = (
    request: Request,
    reply: Reply,
    write: Writer,
  ): Effect.Effect<void, CallerGone> => {
    const { operation } = request;
    const answer = (result: Result.Result<GoJson, string>) =>
      write(
        Result.isSuccess(result)
          ? frame({ ok: true, result: result.success })
          : errorFrame(result.failure),
      );
    if (operation.startsWith("process.")) return processRequest(request, write);
    switch (operation) {
      case "lake-resolve":
        return answer(
          resolveMember(request.workspace, request.cwd).pipe(
            Result.map((found) => memberResult(found)),
          ),
        );
      case "invoke":
        return invoke({ members, transport, resolve: resolveMember }, request, reply, write);
      case "lake-start":
        return Effect.flatMap(startLake(request), (result) => answer(result));
      case "lake-stop":
      case "lake-restart":
        return Effect.flatMap(stopLake(request, operation === "lake-restart"), (result) =>
          answer(result),
        );
      case "lake-status":
        return Effect.flatMap(
          members.locked(Effect.sync(() => resolveMember(request.workspace, request.cwd))),
          (found) => answer(found.pipe(Result.map((live) => lakeStatus(live)))),
        );
      case "lake-info":
        return Effect.flatMap(
          members.locked(Effect.sync(() => resolveMember(request.workspace, request.cwd))),
          (found) => answer(found.pipe(Result.map((live) => lakeInfo(live)))),
        );
      case "lake-list":
        return answer(Result.succeed(lakeList(members.registry())));
      case "status":
        return custody.activeProcesses.pipe(
          Effect.flatMap((activeProcesses) =>
            answer(Result.succeed(status(members.registry(), { ...facts, activeProcesses }))),
          ),
        );
      case "stop":
        return write(frame({ ok: true, result: { stopping: true } })).pipe(
          Effect.ensuring(Deferred.done(stopRequested, Exit.void)),
        );
      default:
        return write(
          errorFrame(
            pending.has(operation)
              ? `${operation} is not implemented in the Bun supervisor yet`
              : `unknown Botlake operation: ${operation}`,
          ),
        );
    }
  };

  /** Relayed to the workspace's custody as bytes; never waits on the lifecycle lock or a member. */
  const processRequest = (request: Request, write: Writer) =>
    Effect.gen(function* () {
      let path: string;
      try {
        path = canonical(request.workspace);
      } catch (error) {
        return yield* write(errorFrame(messageOf(error)));
      }
      const result = yield* Effect.result(
        custody.request(path, request.operation, request.payload),
      );
      yield* write(
        Result.isSuccess(result)
          ? frame({ ok: true, result: result.success })
          : errorFrame(result.failure.message),
      );
    });

  /** Go's `up`: an existing member is returned as it is. */
  const startLake = (request: Request) =>
    Effect.gen(function* () {
      const lakeOptions = decodeLakeOptions(request.payload);
      if (Result.isFailure(lakeOptions)) return Result.fail(lakeOptions.failure.message);
      let target = request.workspace;
      const named = resolveMember(target, request.cwd);
      if (Result.isSuccess(named)) target = named.success.path;
      if (!isAbsolute(target) && request.cwd !== "") target = join(request.cwd, target);
      return yield* members.locked(
        Effect.gen(function* () {
          let path: string;
          try {
            path = canonical(target);
          } catch (error) {
            return Result.fail(messageOf(error));
          }
          const existing = member(members.registry(), path);
          if (existing !== undefined) return Result.succeed(memberResult(existing));
          return settledMember(
            path,
            yield* members.request(path, { type: "START", env: lakeOptions.success.env ?? null }),
            "lake is recovering",
          );
        }),
      );
    });

  const stopLake = (request: Request, restart: boolean) =>
    Effect.gen(function* () {
      const lakeOptions = decodeLakeOptions(request.payload);
      if (Result.isFailure(lakeOptions)) return Result.fail(lakeOptions.failure.message);
      return yield* members.locked(
        Effect.gen(function* () {
          const found = resolveMember(request.workspace, request.cwd);
          if (Result.isFailure(found)) return Result.fail(found.failure);
          const event: LifecycleRequest = restart
            ? { type: "RESTART", env: lakeOptions.success.env ?? null }
            : { type: "STOP", reason: "stop" };
          const settled = yield* members.request(found.success.path, event);
          if (!restart && settled?.outcome.ok === true)
            return Result.succeed(memberResult(found.success));
          return settledMember(found.success.path, settled, "lake is already draining");
        }),
      );
    });

  const settledMember = (
    path: string,
    settled: Settled | undefined,
    refused: string,
  ): Result.Result<GoJson, string> => {
    if (settled === undefined)
      return Result.fail(members.registry().stopping ? "supervisor is stopping" : refused);
    const { outcome } = settled;
    if (!outcome.ok) return Result.fail(outcome.message);
    const found: Member | undefined = settled.member;
    return found === undefined
      ? Result.fail(`lake ${path} settled without a published member`)
      : Result.succeed(memberResult(found));
  };

  const handle: HandleRequest = (line, reply) =>
    runPromise(
      dispatch(line, reply).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void;
          const failure = Cause.findErrorOption(cause);
          if (Option.isSome(failure) && failure.value instanceof CallerGone)
            return Effect.logInfo("caller disconnected before the reply was written");
          return Effect.logError("request failed", cause);
        }),
      ),
    );

  const supervisor: Supervisor = {
    handle,
    stopRequested: Deferred.await(stopRequested),
    fatal: Deferred.await(fatal),
    shutdown,
    describe: members.describe,
  };
  return supervisor;
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

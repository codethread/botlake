/* oxlint-disable import/max-dependencies -- Effect is imported module by module, as the plan requires, and each counts. */
/**
 * The supervisor: one request line in, protocol frames out. Operations are a dispatch table over the
 * member interpreter, custody and the relay. Shutdown has one idempotent owner.
 */
import { isAbsolute, join } from "node:path";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { envChangeResult, validateEnvChange } from "../domain/env.ts";
import {
  hostStatus,
  lakeInfo,
  lakeList,
  lakeStatus,
  member,
  memberResult,
  resolve,
  status,
  type Member,
  type SupervisorFacts,
} from "../domain/lake/registry.ts";
import {
  decodeEnvChange,
  decodeLakeOptions,
  decodeRequest,
  errorFrame,
  frame,
  type Request,
} from "../domain/wire/client.ts";
import type { FrameValue } from "../domain/wire/frames.ts";
import type { CapturedJobsPort } from "../ports/jobs.ts";
import type { LakeHostPort } from "../ports/lake-host.ts";
import type { LakeTransport } from "../ports/lake-transport.ts";
import type { HandleRequest, Reply, ListenerStats } from "../ports/listener.ts";
import type { LogStats } from "../ports/logging.ts";
import type { SupervisorEnv } from "../ports/supervisor-env.ts";
import type { WorkspaceCustodies } from "../ports/workspace-custodies.ts";
import { restartHost } from "./host-operations.ts";
import { buildInspectSnapshot, type MemoryStats } from "./inspect.ts";
import { makeInstaller } from "./install.ts";
import { invoke } from "./invoke.ts";
import { withLogContext } from "./logging.ts";
import { makeMembers, type LifecycleRequest, type Settled } from "./members.ts";
import { aborted, CallerGone, writer, type Writer } from "./reply.ts";
import { makeStartLocks } from "./start-locks.ts";
import { countedTransport, defaultUpstreamLimit } from "./upstream-limit.ts";

export interface SupervisorOptions {
  readonly env: SupervisorEnv;
  readonly logging: () => LogStats;
  readonly listener: () => ListenerStats;
  readonly host: LakeHostPort;
  readonly jobs: CapturedJobsPort;
  readonly transport: LakeTransport;
  readonly custody: WorkspaceCustodies;
  /** Go's `canonical`: absolute against the supervisor's directory, links followed, Go's errors. */
  readonly canonical: (path: string) => string;
  readonly facts: SupervisorFacts;
  readonly memory: () => MemoryStats;
  readonly randomId: () => string;
  readonly upstreamLimit?: number;
}

export interface Supervisor {
  readonly handle: HandleRequest;
  /** Completes once a caller has been told the supervisor is stopping. */
  readonly stopRequested: Effect.Effect<void>;
  /** Synchronously fences starts and recovery without draining any lake or stopping custody. */
  readonly refuseStarts: () => void;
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

export const makeSupervisor = Effect.fnUntraced(function* (options: SupervisorOptions) {
  const { custody, canonical, facts } = options;
  const canonicalPath = (path: string) =>
    Effect.result(Effect.try({ try: () => canonical(path), catch: messageOf }));
  const startedAt = yield* Clock.monotonicTimeNanos;
  const fatal = Deferred.makeUnsafe<Cause.Cause<unknown>>();
  const stopRequested = Deferred.makeUnsafe<void>();
  const members = yield* makeMembers({
    host: options.host,
    custody,
    randomId: options.randomId,
    fatal: (cause) => {
      Deferred.doneUnsafe(fatal, Effect.succeed(cause));
    },
  });
  const transport = countedTransport(
    options.transport,
    options.upstreamLimit ?? defaultUpstreamLimit,
  );
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  const withStartLock = makeStartLocks();
  const installer = yield* makeInstaller(options.jobs, () => members.registry().stopping);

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
      yield* Effect.all([installer.shutdown, members.locked(members.stopAll)], {
        concurrency: "unbounded",
        discard: true,
      });
      yield* custody.shutdown;
      yield* Effect.logInfo("lakes drained and custody stopped");
    }).pipe(Effect.ensuring(Deferred.done(shutdownDone, Exit.void)));
  });

  const dispatch = Effect.fnUntraced(function* (line: Uint8Array, reply: Reply) {
    const write = writer(reply);
    const decoded = decodeRequest(line);
    if (Result.isFailure(decoded)) {
      yield* Effect.logWarning("malformed supervisor request").pipe(
        Effect.annotateLogs({ error: decoded.failure.message }),
      );
      return yield* write(errorFrame(decoded.failure.message));
    }
    const request = decoded.success;
    yield* operate(request, reply, write).pipe(withLogContext({ request_id: request.requestId }));
  });

  const operate = (
    request: Request,
    reply: Reply,
    write: Writer,
  ): Effect.Effect<void, CallerGone> => {
    const { operation } = request;
    const answer = (result: Result.Result<FrameValue, string>) =>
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
      case "lake-install-start":
        return startLake(request, reply, write);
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
      case "env-add":
      case "env-remove": {
        const changed = decodeEnvChange(request.payload).pipe(
          Result.mapError((error) => error.message),
          Result.flatMap((change) => validateEnvChange(operation, change)),
          Result.map((change) => {
            options.env.change(change);
            return envChangeResult(change);
          }),
        );
        return answer(changed);
      }
      case "host-status":
        return answer(Result.succeed(hostStatus(members.registry())));
      case "restart-host":
        return Effect.flatMap(restartHost(members, request.requestId), answer);
      case "inspect":
      case "status":
        return Effect.all([custody.snapshot, Clock.monotonicTimeNanos]).pipe(
          Effect.flatMap(([snapshot, now]) => {
            const result =
              operation === "inspect"
                ? buildInspectSnapshot({
                    facts,
                    uptimeMs: Number((now - startedAt) / 1_000_000n),
                    memory: options.memory(),
                    members,
                    transport,
                    listener: options.listener,
                    logging: options.logging(),
                    custody: snapshot,
                  })
                : status(members.registry(), facts, snapshot);
            return write(frame({ ok: true, result }));
          }),
        );
      case "stop":
        return write(frame({ ok: true, result: { stopping: true } })).pipe(
          Effect.ensuring(Deferred.done(stopRequested, Exit.void)),
        );
      default:
        return write(errorFrame(`unknown Botlake operation: ${operation}`));
    }
  };

  /** Relayed to the workspace's custody as bytes; never waits on the lifecycle lock or a member. */
  const processRequest = (request: Request, write: Writer) =>
    Effect.gen(function* () {
      const resolved = yield* canonicalPath(request.workspace);
      if (Result.isFailure(resolved)) return yield* write(errorFrame(resolved.failure));
      const path = resolved.success;
      const result = yield* Effect.result(
        custody.request(path, request.operation, request.payload),
      );
      if (Result.isFailure(result))
        yield* Effect.logWarning("custody request failed").pipe(
          Effect.annotateLogs({
            member: path,
            operation: request.operation,
            error: result.failure.message,
          }),
        );
      yield* write(
        Result.isSuccess(result)
          ? frame({ ok: true, result: result.success })
          : errorFrame(result.failure.message),
      );
    });

  /** Go's `up`: an existing member is returned as it is, without installing. */
  const startLake = (request: Request, reply: Reply, write: Writer) => {
    const installing = request.operation === "lake-install-start";
    const signal = installing
      ? AbortSignal.any([reply.readEOF, reply.disconnected])
      : reply.disconnected;
    const start = Effect.gen(function* () {
      const lakeOptions = decodeLakeOptions(request.payload);
      if (Result.isFailure(lakeOptions))
        return yield* write(errorFrame(lakeOptions.failure.message));
      const requestedAt = installing ? yield* Clock.monotonicTimeNanos : undefined;
      const named = resolveMember(request.workspace, request.cwd);
      let target = Result.isSuccess(named) ? named.success.path : request.workspace;
      if (!isAbsolute(target) && request.cwd !== "") target = join(request.cwd, target);
      const resolved = yield* canonicalPath(target);
      if (Result.isFailure(resolved)) return yield* write(errorFrame(resolved.failure));
      const path = resolved.success;
      const env = lakeOptions.success.env ?? null;
      // Only consult these states while holding the lifecycle lock.
      const existing = (): Result.Result<FrameValue, string> | undefined => {
        const registry = members.registry();
        const found = member(registry, path);
        if (found !== undefined) return Result.succeed(memberResult(found));
        if (registry.stopping) return Result.fail("supervisor is stopping");
        const fenced = installer.refusal(path);
        if (fenced !== undefined) return Result.fail(fenced);
        if (registry.members.get(path)?.value === "recovering")
          return Result.fail("lake is recovering");
        return undefined;
      };
      let diagnostics = "";
      const result = yield* withStartLock(
        path,
        Effect.gen(function* () {
          if (requestedAt !== undefined) {
            const before = yield* members.locked(Effect.sync(existing));
            if (before !== undefined) return before;
            if (signal.aborted) return;
            const installed = yield* installer.install(path, env ?? {}, requestedAt);
            if (Result.isFailure(installed)) return installed;
            diagnostics = installed.success;
          }
          // Waiting for either permit is cancellable; after admission, keep both through settle.
          return yield* members.locked(
            Effect.gen(function* () {
              if (signal.aborted) return;
              const after = existing();
              if (after !== undefined) return after;
              return settledMember(
                path,
                yield* members.request(path, { type: "START", env }, request.requestId),
                "lake is recovering",
              );
            }).pipe(Effect.uninterruptible),
          );
        }),
      );
      if (result === undefined || signal.aborted) return;
      yield* write(
        Result.isSuccess(result)
          ? frame({ ok: true, result: result.success, diagnostics })
          : errorFrame(result.failure, diagnostics),
      );
    });
    return Effect.raceFirst(aborted(signal), start);
  };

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
          const settled = yield* members.request(found.success.path, event, request.requestId);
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
  ): Result.Result<FrameValue, string> => {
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
    refuseStarts: members.beginShutdown,
    shutdown,
    describe: members.describe,
  };
  return supervisor;
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

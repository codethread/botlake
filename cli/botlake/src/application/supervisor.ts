/* oxlint-disable import/max-dependencies -- Effect is imported module by module, as the plan requires, and each counts. */
/**
 * The supervisor: one request line in, protocol frames out. Operations are a dispatch table over the
 * member interpreter, custody and the relay. Shutdown has one idempotent owner.
 */
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import { envChangeResult, validateEnvChange } from "../domain/env.ts";
import {
  hostStatus,
  lakeInfo,
  lakeList,
  lakeStatus,
  member,
  memberResult,
  namedMember,
  resolve,
  status,
  type Member,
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
import { LakeTransport } from "../ports/lake-transport.ts";
import {
  ListenerInspection,
  type CallerGone,
  type HandleRequest,
  type Reply,
  type Writer,
} from "../ports/listener.ts";
import { LogInspection } from "../ports/logging.ts";
import { SupervisorEnv } from "../ports/supervisor-env.ts";
import { InspectNative, SupervisorFacts, SupervisorMemory } from "../ports/supervisor-runtime.ts";
import { TraceExport } from "../ports/tracing.ts";
import { WorkspaceCustodies } from "../ports/workspace-custodies.ts";
import { WorkspacePaths } from "../ports/workspace-paths.ts";
import { restartHost } from "./host-operations.ts";
import { buildInspectSnapshot } from "./inspect.ts";
import { inspectIdentity, inspectPath } from "./inspection-limits.ts";
import { Installer, installerLayer } from "./install.ts";
import { invoke, type InvokeTail } from "./invoke.ts";
import { withLogContext } from "./logging.ts";
import {
  Members,
  SupervisorFailure,
  membersLayer,
  publishSupervisorDefect,
  type LifecycleRequest,
  type Settled,
} from "./members.ts";
import { reportCallerGone } from "./reply.ts";
import { UpstreamLimit, countedTransport } from "./upstream-limit.ts";

interface SupervisorOperations {
  readonly handle: HandleRequest;
  /** Completes once a caller has been told the supervisor is stopping. */
  readonly stopRequested: Effect.Effect<void>;
  /** Synchronously fences starts and recovery without draining any lake or stopping custody. */
  readonly refuseStarts: () => void;
  /** Completes with the cause when an essential fiber fails. */
  readonly fatal: Effect.Effect<Cause.Cause<unknown>>;
  /** Fatal exit only: fence custody launches and report live handles, without stopping them. */
  readonly logLive: Effect.Effect<void>;
  /**
   * Idempotent: refuse new starts and recovery, drain every lake in parallel while `process.*`
   * keeps answering, then stop custody. Closing sockets and the lock belongs to the caller.
   */
  readonly shutdown: Effect.Effect<void>;
  /** Members and their states, for a log line. */
  readonly describe: () => readonly object[];
}

export class Supervisor extends Context.Service<Supervisor, SupervisorOperations>()(
  "botlake/Supervisor",
) {}

const makeSupervisor = Effect.gen(function* () {
  const custody = yield* WorkspaceCustodies;
  const { canonical } = yield* WorkspacePaths;
  const facts = yield* SupervisorFacts;
  const listener = yield* ListenerInspection;
  const logging = yield* LogInspection;
  const tracing = yield* TraceExport;
  const memory = yield* SupervisorMemory;
  const inspectNative = yield* InspectNative;
  const supervisorEnv = yield* SupervisorEnv;
  const members = yield* Members;
  const installer = yield* Installer;
  const fatal = yield* SupervisorFailure;
  const reportDefect = (exit: Exit.Exit<unknown, unknown>) => publishSupervisorDefect(fatal, exit);
  const startedAt = yield* Clock.monotonicTimeNanos;
  const stopRequested = Deferred.makeUnsafe<void>();
  const transport = countedTransport(yield* LakeTransport, yield* UpstreamLimit);
  // A lookup holds a reference even while queued; the last starter releases the key.
  const startLocks = yield* RcMap.make({ lookup: (_path: string) => Semaphore.make(1) });

  const canonicalOrNull = (target: string, cwd: string) =>
    canonical(target, cwd).pipe(
      Effect.result,
      Effect.map((result) => Result.getOrNull(result)),
    );
  // The live canonicalizer traces filesystem work; the in-memory name route stays in the open span.
  const resolveMember = (target: string, cwd: string) => {
    const named = namedMember(members.registry(), target);
    return named === undefined
      ? canonicalOrNull(target, cwd).pipe(
          Effect.map((path) => resolve(members.registry(), target, path)),
        )
      : Effect.succeed(Result.succeed(named));
  };
  const withLockedMember = Effect.fn("supervisor.withLockedMember")(function* <A>(
    target: string,
    cwd: string,
    use: (found: Member) => Effect.Effect<Result.Result<A, string>>,
  ) {
    if (namedMember(members.registry(), target) !== undefined) {
      const named = yield* members.locked(
        Effect.suspend(() => {
          const found = namedMember(members.registry(), target);
          return found === undefined ? Effect.succeed(null) : use(found);
        }),
      );
      if (named !== null) return named;
    }
    // A name may have disappeared while we waited. Resolve the fallback outside the lock, then
    // re-check name precedence against the snapshot that actually decides the operation.
    const path = yield* canonicalOrNull(target, cwd);
    return yield* members.locked(
      Effect.suspend(() => {
        const found = resolve(members.registry(), target, path);
        return Result.isFailure(found)
          ? Effect.succeed(Result.fail(found.failure))
          : use(found.success);
      }),
    );
  });

  const shutdownDone = Deferred.makeUnsafe<void>();
  let shuttingDown = false;
  const shutdown = Effect.fn("supervisor.shutdown")(function* () {
    if (shuttingDown) return yield* Deferred.await(shutdownDone);
    shuttingDown = true;
    yield* Effect.gen(function* () {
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

  const dispatch = Effect.fn("supervisor.dispatch")(function* (
    line: Uint8Array,
    reply: Reply,
    continueWith: (tail: InvokeTail) => void,
  ) {
    const write = reply.write;
    const decoded = decodeRequest(line);
    if (Result.isFailure(decoded)) {
      yield* Effect.logWarning("malformed supervisor request").pipe(
        Effect.annotateLogs({ error: decoded.failure.message }),
      );
      return yield* write(errorFrame(decoded.failure.message));
    }
    const request = decoded.success;
    yield* Effect.annotateCurrentSpan({
      operation: inspectIdentity(request.operation),
      request_id: inspectIdentity(request.requestId),
    });
    yield* (
      request.operation === "invoke"
        ? invoke(
            { members, transport, resolve: resolveMember, reportDefect },
            request,
            reply,
            write,
            continueWith,
          )
        : operate(request, reply, write)
    ).pipe(
      Effect.catch(() => reportCallerGone),
      withLogContext({ request_id: request.requestId }),
    );
  });

  const operate = Effect.fn("supervisor.operate")((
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
        return resolveMember(request.workspace, request.cwd).pipe(
          Effect.flatMap((found) =>
            Result.isFailure(found)
              ? answer(Result.fail(found.failure))
              : answer(Result.succeed(memberResult(found.success))),
          ),
        );
      case "lake-start":
      case "lake-install-start":
        return startLake(request, reply, write);
      case "lake-stop":
      case "lake-restart":
        return Effect.flatMap(stopLake(request, operation === "lake-restart"), (result) =>
          answer(result),
        );
      case "lake-status":
      case "lake-info":
        return withLockedMember<FrameValue>(request.workspace, request.cwd, (found) =>
          Effect.succeed(
            Result.succeed(operation === "lake-status" ? lakeStatus(found) : lakeInfo(found)),
          ),
        ).pipe(Effect.flatMap((result) => answer(result)));
      case "lake-list":
        return answer(Result.succeed(lakeList(members.registry())));
      case "env-add":
      case "env-remove": {
        const changed = decodeEnvChange(request.payload).pipe(
          Result.mapError((error) => error.message),
          Result.flatMap((change) => validateEnvChange(operation, change)),
          Result.map((change) => {
            supervisorEnv.change(change);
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
                    memory: memory(),
                    native: inspectNative(),
                    members,
                    transport,
                    listener,
                    logging: logging(),
                    tracing: tracing.inspect(),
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
  });

  /** Relayed to the workspace's custody as bytes; never waits on the lifecycle lock or a member. */
  const processRequest = Effect.fn("supervisor.processRequest")(function* (
    request: Request,
    write: Writer,
  ) {
    const resolved = yield* Effect.result(canonical(request.workspace, ""));
    if (Result.isFailure(resolved)) return yield* write(errorFrame(resolved.failure.message));
    const path = resolved.success;
    yield* Effect.annotateCurrentSpan({
      member: inspectPath(path),
      operation: inspectIdentity(request.operation),
    });
    const result = yield* Effect.result(
      custody.request(path, request.operation, request.payload).pipe(Effect.uninterruptible),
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
  const startLake = Effect.fn("supervisor.startLake")(function* (
    request: Request,
    reply: Reply,
    write: Writer,
  ) {
    const installing = request.operation === "lake-install-start";
    if (installing && reply.hasReadEOF()) return;
    const start = Effect.gen(function* () {
      const lakeOptions = decodeLakeOptions(request.payload);
      if (Result.isFailure(lakeOptions))
        return yield* write(errorFrame(lakeOptions.failure.message));
      const requestedAt = installing ? yield* Clock.monotonicTimeNanos : undefined;
      const named = namedMember(members.registry(), request.workspace);
      const resolved = yield* Effect.result(
        canonical(named?.path ?? request.workspace, request.cwd),
      );
      if (Result.isFailure(resolved)) return yield* write(errorFrame(resolved.failure.message));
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
      const lockedStart = Effect.gen(function* () {
        if (requestedAt !== undefined) {
          const before = yield* members.locked(Effect.sync(existing));
          if (before !== undefined) return before;
          if (installing && reply.hasReadEOF()) return;
          const installed = yield* installer.install(path, env ?? {}, requestedAt);
          if (Result.isFailure(installed)) return installed;
          diagnostics = installed.success;
        }
        // Waiting for either permit is cancellable; after admission, keep both through settle.
        return yield* members.locked(
          Effect.gen(function* () {
            if (installing && reply.hasReadEOF()) return;
            const after = existing();
            if (after !== undefined) return after;
            return settledMember(
              path,
              yield* members.request(path, { type: "START", env }, request.requestId),
              "lake is recovering",
            );
          }).pipe(Effect.uninterruptible),
        );
      });
      const result = yield* RcMap.get(startLocks, path).pipe(
        Effect.flatMap((permit) => permit.withPermit(lockedStart)),
        Effect.scoped,
      );
      if (result === undefined || (installing && reply.hasReadEOF())) return;
      yield* write(
        Result.isSuccess(result)
          ? frame({ ok: true, result: result.success, diagnostics })
          : errorFrame(result.failure, diagnostics),
      );
    });
    yield* installing ? Effect.raceFirst(reply.readEOF, Effect.onExit(start, reportDefect)) : start;
  });

  const stopLake = Effect.fn("supervisor.stopLake")(function* (request: Request, restart: boolean) {
    const lakeOptions = decodeLakeOptions(request.payload);
    if (Result.isFailure(lakeOptions)) return Result.fail(lakeOptions.failure.message);
    return yield* withLockedMember(request.workspace, request.cwd, (found) =>
      Effect.gen(function* () {
        const event: LifecycleRequest = restart
          ? { type: "RESTART", env: lakeOptions.success.env ?? null }
          : { type: "STOP", reason: "stop" };
        const settled = yield* members.request(found.path, event, request.requestId);
        if (!restart && settled?.outcome.ok === true) return Result.succeed(memberResult(found));
        return settledMember(found.path, settled, "lake is already draining");
      }).pipe(Effect.uninterruptible),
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

  // Do not keep an outer span alive while an invocation streams its tail.
  const handle: HandleRequest = Effect.fnUntraced(
    function* (line, reply) {
      let tail: InvokeTail | undefined;
      yield* dispatch(line, reply, (next) => {
        tail = next;
      });
      if (tail !== undefined) yield* tail;
    },
    Effect.scoped,
    (effect) =>
      effect.pipe(
        Effect.catch(() => reportCallerGone),
        Effect.onExit((exit: Exit.Exit<void>) => reportDefect(exit)),
      ),
  );

  return {
    handle,
    stopRequested: Deferred.await(stopRequested),
    fatal: Deferred.await(fatal),
    logLive: custody.logLive,
    refuseStarts: members.beginShutdown,
    shutdown: shutdown(),
    describe: members.describe,
  } satisfies SupervisorOperations;
});

const dispatcherLayer = Layer.effect(Supervisor, makeSupervisor);

export const supervisorLayer = dispatcherLayer.pipe(
  Layer.provide(installerLayer.pipe(Layer.provideMerge(membersLayer))),
  Layer.provide(Layer.effect(SupervisorFailure, Deferred.make<Cause.Cause<unknown>>())),
);

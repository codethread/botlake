/**
 * `invoke`: admit one call to a published member, post it to the lake and relay the reply. The
 * translator decides every frame; this module only moves bytes and signals. A caller that goes
 * away, by read end-of-file or a failed write, aborts the upstream exchange at once.
 */
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import type { Member } from "../domain/lake/registry.ts";
import { notAdmitted, openRelay, relay, type RelayInput } from "../domain/lake/relay.ts";
import { type DrainReason, errorFrame, type Request } from "../domain/wire/client.ts";
import { invokeFrameLimit, lineFramer, type Framed } from "../domain/wire/framer.ts";
import { buildInvocation, readInvokePayload } from "../domain/wire/invocation.ts";
import { LakeStreamLost } from "../ports/lake-stream-lost.ts";
import type { Reply, Writer, CallerGone } from "../ports/listener.ts";
import { traceIds } from "../ports/tracing.ts";
import { inspectPath } from "./inspection-limits.ts";
import { withLogContext } from "./logging.ts";
import type { MemberOperations } from "./members.ts";
import { reportCallerGone } from "./reply.ts";
import { type CountedTransport, UpstreamSaturated } from "./upstream-limit.ts";

export interface InvokeDeps {
  readonly members: MemberOperations;
  readonly transport: CountedTransport;
  readonly reportDefect: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>;
  readonly resolve: (target: string, cwd: string) => Effect.Effect<Result.Result<Member, string>>;
}

export type InvokeTail = Effect.Effect<void, CallerGone>;

export const invoke = Effect.fn("invoke.open")(function* (
  deps: InvokeDeps,
  request: Request,
  reply: Reply,
  write: Writer,
  continueWith: (tail: InvokeTail) => void,
) {
  const payload = readInvokePayload(request.payload);
  if (Result.isFailure(payload)) return yield* write(errorFrame(payload.failure.message));
  // An unresolved path belongs to this request. A disconnected client must not leave it pending.
  const found = yield* Effect.raceFirst(
    reply.readEOF.pipe(Effect.as(null)),
    Effect.onExit(
      deps.resolve(payload.success.workspace ?? request.workspace, request.cwd),
      deps.reportDefect,
    ),
  );
  if (found === null) return;
  if (Result.isFailure(found)) return yield* write(errorFrame(found.failure));
  const target = found.success;
  yield* Effect.annotateCurrentSpan({
    member: inspectPath(target.path),
    generation: target.generation,
  });
  // Nobody is waiting for a caller that has already gone; do not admit or post its call.
  if (reply.hasReadEOF()) return;
  let drain: DrainReason | undefined;
  const drainWindow = Deferred.makeUnsafe<Effect.Effect<void>>();
  const admission = deps.members.admit(target, request.requestId, (reason, expired) => {
    drain = reason;
    Deferred.doneUnsafe(drainWindow, Effect.succeed(expired));
  });
  if (admission === undefined) return yield* write(errorFrame("workspace is not running"));
  if (!admission.admitted) return yield* write(notAdmitted(target.path, admission.reason));
  const { invocationId, socket, diagnostics } = admission;

  yield* Scope.addFinalizer(
    yield* Effect.scope,
    Effect.sync(() => {
      diagnostics.finish();
      deps.members.settled(target, invocationId);
    }),
  );
  yield* Effect.annotateCurrentSpan("invocation_id", invocationId);
  const ids = yield* Effect.option(Effect.currentSpan).pipe(
    Effect.map(Option.match({ onNone: () => ({}), onSome: traceIds })),
  );
  const fields = {
    member: target.path,
    generation: target.generation,
    request_id: request.requestId,
    invocation_id: invocationId,
  };
  const disconnectLog = Effect.logInfo("caller disconnected; lake exchange aborted");
  const callerGone = reply.readEOF.pipe(Effect.andThen(disconnectLog));
  let state = openRelay({ requestId: request.requestId, invocationId, workspace: target.path });
  const writes = Effect.fnUntraced(function* (frames: readonly Uint8Array[]) {
    for (const frame of frames) yield* write(frame, diagnostics.backpressure);
  });
  /** Applies a drain the member announced before `input`, as Go reads its drain reason. */
  const step = Effect.fnUntraced(function* (input: RelayInput) {
    if (drain !== undefined && state.drain === undefined)
      state = relay(state, { type: "drain", reason: drain }).state;
    const awaiting = state.phase === "awaiting";
    const result = relay(state, input);
    state = result.state;
    if (awaiting && state.phase === "streaming") diagnostics.streaming();
    if (state.phase === "done") diagnostics.phase("terminal");
    if (result.anomaly !== undefined)
      yield* Effect.logWarning("relay anomaly; response ended without a terminal frame").pipe(
        Effect.annotateLogs({ anomaly: result.anomaly }),
      );
    return result;
  });

  // The transport finalizers and Stream pull capture their context for the full exchange.
  // Remove the local span and stack before acquiring either; retain only correlation strings.
  const relayContext = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    effect.pipe(
      Effect.updateContext((context: Context.Context<Scope.Scope>) =>
        Context.omit(Tracer.ParentSpan, References.CurrentStackFrame)(context),
      ),
      Effect.annotateLogs(ids),
    );
  const open = Effect.gen(function* () {
    const body = buildInvocation(payload.success, {
      workspace: target.path,
      requestId: request.requestId,
      generation: target.generation,
      invocationId,
    });
    const requestScope = yield* Effect.scope;
    const upstream = yield* Scope.fork(requestScope);
    const closeUpstream = Scope.close(upstream, Exit.void);
    const inUpstream = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
      Scope.provide(upstream)(relayContext(effect));
    diagnostics.phase("awaiting-response");
    const posted = yield* Effect.result(inUpstream(deps.transport.post(socket, body)));
    diagnostics.phase("relaying");
    if (Result.isFailure(posted)) {
      const error = posted.failure;
      if (error instanceof UpstreamSaturated) {
        diagnostics.phase("terminal");
        yield* Effect.logWarning(error.message);
        return yield* write(errorFrame(error.message), diagnostics.backpressure);
      }
      yield* Effect.logWarning("lake invocation failed before a reply").pipe(
        Effect.annotateLogs({ error: error.message }),
      );
      const result = yield* step(
        error.status === undefined
          ? { type: "unavailable", message: error.message }
          : { type: "rejected", message: error.message },
      );
      return yield* writes(result.frames);
    }

    const pull = yield* inUpstream(Stream.toPull(posted.success));
    const framer = lineFramer(invokeFrameLimit);
    function* framedInputs({ lines, error }: Framed): Generator<RelayInput> {
      let buffered = framer.buffered + lines.reduce((total, line) => total + line.byteLength, 0);
      diagnostics.buffered(buffered);
      for (const line of lines) {
        yield { type: "frame", line };
        buffered -= line.byteLength;
        diagnostics.buffered(buffered);
      }
      if (error !== undefined) yield { type: "end", error: error.message };
    }
    const lakeChunks = Effect.onExit(Effect.result(pull), deps.reportDefect);
    const drainExpired = Deferred.await(drainWindow).pipe(
      Effect.flatten,
      Effect.as({ expired: true } as const),
    );
    function* inputs(next: Effect.Success<typeof lakeChunks>): Generator<RelayInput> {
      if (Result.isSuccess(next)) {
        for (const chunk of next.success) yield* framedInputs(framer.push(chunk));
      } else if (next.failure instanceof LakeStreamLost) {
        yield { type: "end", error: next.failure.message };
      } else {
        yield* framedInputs(framer.end());
        yield { type: "end", error: undefined };
      }
    }
    let pending: Iterator<RelayInput> = [][Symbol.iterator]();
    const nextInput = Effect.gen(function* () {
      for (;;) {
        const next = pending.next();
        if (next.done !== true) return next.value;
        // A streaming exchange either gets the runner's terminal, or reaches the member's
        // finish bound (immediately for a runner that needs the relay to close first).
        diagnostics.phase("awaiting-frame");
        const incoming =
          state.phase === "streaming"
            ? yield* Effect.raceFirst(lakeChunks, drainExpired)
            : yield* lakeChunks;
        diagnostics.phase("relaying");
        if ("expired" in incoming) return { type: "end", error: undefined } as const;
        pending = inputs(incoming);
      }
    });
    const tail = Effect.gen(function* () {
      while (state.phase !== "done") {
        const result = yield* step(yield* nextInput);
        if (result.state.phase === "done") yield* closeUpstream;
        yield* writes(result.frames);
      }
    });
    while (state.phase !== "done") {
      const result = yield* step(yield* nextInput);
      if (result.opened) {
        // Expiry closes the socket even if a downstream write is backpressured.
        yield* Effect.forkIn(
          drainExpired.pipe(Effect.andThen(closeUpstream), Effect.onExit(deps.reportDefect)),
          requestScope,
        );
        const [opener] = result.frames;
        yield* write(opener, diagnostics.backpressure);
        // Leave both spans before pulling any more data (even when already buffered).
        continueWith(
          Effect.raceFirst(Effect.onExit(tail, deps.reportDefect), callerGone).pipe(
            Effect.catch(() => reportCallerGone),
            Effect.onInterrupt(() => disconnectLog),
            withLogContext(fields),
            Effect.annotateLogs(ids),
          ),
        );
        return;
      }
      yield* writes(result.frames);
    }
  });
  yield* Effect.raceFirst(Effect.onExit(open, deps.reportDefect), callerGone).pipe(
    Effect.catch(() => reportCallerGone),
    Effect.onInterrupt(() => disconnectLog),
    withLogContext(fields),
  );
});

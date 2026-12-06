/* oxlint-disable import/max-dependencies -- Effect is imported module by module, as the plan requires, and each counts. */
/**
 * `invoke`: admit one call to a published member, post it to the lake and relay the reply. The
 * translator decides every frame; this module only moves bytes and signals. A caller that goes
 * away, by read end-of-file or a failed write, aborts the upstream exchange at once.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import type { Member } from "../domain/lake/registry.ts";
import { notAdmitted, openRelay, relay, type RelayInput } from "../domain/lake/relay.ts";
import { type DrainReason, errorFrame, type Request } from "../domain/wire/client.ts";
import { invokeFrameLimit, lineFramer, type Framed } from "../domain/wire/framer.ts";
import { buildInvocation, readInvokePayload } from "../domain/wire/invocation.ts";
import { LakeStreamLost } from "../ports/lake-stream-lost.ts";
import type { Reply } from "../ports/listener.ts";
import { withLogContext } from "./logging.ts";
import type { Members } from "./members.ts";
import { aborted, type Writer } from "./reply.ts";
import { type CountedTransport, UpstreamSaturated } from "./upstream-limit.ts";

export interface InvokeDeps {
  readonly members: Members;
  readonly transport: CountedTransport;
  readonly resolve: (target: string, cwd: string) => Result.Result<Member, string>;
}

export const invoke = Effect.fnUntraced(function* (
  deps: InvokeDeps,
  request: Request,
  reply: Reply,
  write: Writer,
) {
  const payload = readInvokePayload(request.payload);
  if (Result.isFailure(payload)) return yield* write(errorFrame(payload.failure.message));
  // Resolution and admission happen in one synchronous step: nothing can move the member between.
  const found = deps.resolve(payload.success.workspace ?? request.workspace, request.cwd);
  if (Result.isFailure(found)) return yield* write(errorFrame(found.failure));
  const target = found.success;
  // Nobody is waiting for a caller that has already gone; do not admit or post its call.
  if (reply.readEOF.aborted || reply.disconnected.aborted) return;
  let drain: DrainReason | undefined;
  const drained = Deferred.makeUnsafe<DrainReason>();
  const admission = deps.members.admit(target, request.requestId, (reason) => {
    drain = reason;
    Deferred.doneUnsafe(drained, Effect.succeed(reason));
  });
  if (admission === undefined) return yield* write(errorFrame("workspace is not running"));
  if (!admission.admitted) return yield* write(notAdmitted(target.path, admission.reason));
  const { invocationId, socket, diagnostics } = admission;

  const exchange = Effect.gen(function* () {
    let state = openRelay({ requestId: request.requestId, invocationId, workspace: target.path });
    /** Applies a drain the member announced before `input`, as Go reads its drain reason. */
    const step = Effect.fnUntraced(function* (input: RelayInput) {
      const inputs: RelayInput[] =
        drain !== undefined && state.drain === undefined && input.type !== "drain"
          ? [{ type: "drain", reason: drain }, input]
          : [input];
      for (const next of inputs) {
        const was = state.phase;
        const result = relay(state, next);
        state = result.state;
        if (was === "awaiting" && state.phase === "streaming") {
          deps.members.streaming(target, invocationId);
          diagnostics.streaming();
        }
        if (state.phase === "done") diagnostics.phase("terminal");
        if (result.anomaly !== undefined)
          yield* Effect.logWarning("relay anomaly; response ended without a terminal frame").pipe(
            Effect.annotateLogs({ anomaly: result.anomaly }),
          );
        for (const frame of result.frames) yield* write(frame, diagnostics.backpressure);
      }
    });

    const body = buildInvocation(payload.success, {
      workspace: target.path,
      requestId: request.requestId,
      generation: target.generation,
      invocationId,
    });
    diagnostics.phase("awaiting-response");
    const posted = yield* Effect.result(deps.transport.post(socket, body));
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
      return yield* step(
        error.status === undefined
          ? { type: "unavailable", message: error.message }
          : { type: "rejected", message: error.message },
      );
    }

    const pull = yield* Stream.toPull(posted.success);
    const framer = lineFramer(invokeFrameLimit);
    const forward = Effect.fnUntraced(function* ({ lines, error }: Framed) {
      let buffered = framer.buffered + lines.reduce((total, line) => total + line.byteLength, 0);
      diagnostics.buffered(buffered);
      for (const line of lines) {
        yield* step({ type: "frame", line });
        buffered -= line.byteLength;
        diagnostics.buffered(buffered);
      }
      if (error !== undefined) yield* step({ type: "end", error: error.message });
    });
    const lakeChunks = Effect.result(pull);
    const drainSignal = Deferred.await(drained).pipe(
      Effect.map((reason) => ({ drain: reason }) as const),
    );
    while (state.phase !== "done") {
      // Only an open stream is interrupted by a drain; a pending unary reply is still read.
      diagnostics.phase("awaiting-frame");
      const next =
        state.phase === "streaming"
          ? yield* Effect.raceFirst(lakeChunks, drainSignal)
          : yield* lakeChunks;
      diagnostics.phase("relaying");
      if ("drain" in next) {
        yield* step({ type: "drain", reason: next.drain });
        continue;
      }
      if (Result.isFailure(next)) {
        const failure = next.failure;
        if (failure instanceof LakeStreamLost) {
          yield* step({ type: "end", error: failure.message });
          continue;
        }
        yield* forward(framer.end());
        yield* step({ type: "end", error: undefined });
        continue;
      }
      for (const chunk of next.success) yield* forward(framer.push(chunk));
    }
  }).pipe(Effect.scoped);

  const callerGone = Effect.raceFirst(aborted(reply.readEOF), aborted(reply.disconnected)).pipe(
    Effect.andThen(Effect.logInfo("caller disconnected; lake exchange aborted")),
  );
  yield* Effect.raceFirst(exchange, callerGone).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        diagnostics.finish();
        deps.members.settled(target, invocationId);
      }),
    ),
    withLogContext({
      member: target.path,
      generation: target.generation,
      request_id: request.requestId,
      invocation_id: invocationId,
    }),
  );
});

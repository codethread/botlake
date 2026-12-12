import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { Fault } from "../core/json.ts";
import { failureValue } from "./effect-bridge.ts";
import { invocationSignal } from "./invocation-interop.ts";
import { invocationDrained } from "./invocations.ts";
import { failure, type InvocationFrame, type WireInvocation } from "./protocol.ts";
import { executeInvocation, type Runtime } from "./runtime.ts";

/** Tracks the transport's admitted exchanges; the runtime owns handlers and reasons. */
export function wireDispatcher(runtime: Runtime) {
  const active = new Set<string>();
  const empty = Deferred.makeUnsafe<void>();
  let draining = false;

  const admit = (id: string) =>
    Effect.sync(() => {
      if (draining) throw invocationDrained;
      if (active.has(id)) throw new Fault("request", "Duplicate active invocation ID");
      active.add(id);
    });

  function invoke<A>(
    id: string,
    request: WireInvocation,
    render: (frame: InvocationFrame) => A,
    caller?: AbortSignal,
  ): Stream.Stream<A> {
    return Stream.unwrap(
      Effect.gen(function* () {
        const admitted = yield* Effect.exit(
          Effect.acquireRelease(admit(id), () =>
            Effect.sync(() => {
              active.delete(id);
              if (draining && active.size === 0) Deferred.doneUnsafe(empty, Effect.void);
            }),
          ),
        );
        if (Exit.isFailure(admitted))
          return Stream.succeed(
            render({
              kind: "error",
              error: failure(failureValue(admitted.cause)),
              streaming: false,
            }),
          );
        const departure = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const signal = invocationSignal(() => new Fault("cancelled", "Caller disconnected"));
            if (caller?.aborted === true) signal.revoke();
            else caller?.addEventListener("abort", signal.revoke, { once: true });
            return signal;
          }),
          (signal) =>
            Effect.sync(() => {
              caller?.removeEventListener("abort", signal.revoke);
              signal.revoke();
            }),
        );
        let text = false;
        let streaming = false;
        const body = Stream.unwrap(
          Effect.gen(function* () {
            const answer = yield* runtime[executeInvocation](
              request.name,
              request.argv ?? ("input" in request ? request.input : {}),
              {
                argv: request.argv !== undefined,
                ...(request.timeout_ms === undefined ? {} : { timeoutMs: request.timeout_ms }),
                requestId: request.request_id,
                ...(request.identity === undefined ? {} : { identity: request.identity }),
                env: request.env,
                ...(request.payloads === undefined ? {} : { payloads: request.payloads }),
                ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
                ...(request.worktree_root === undefined
                  ? {}
                  : { worktreeRoot: request.worktree_root }),
                ...(request.git_common_dir === undefined
                  ? {}
                  : { gitCommonDir: request.git_common_dir }),
                terminal: { isTTY: request.is_tty ?? false, columns: request.tty_col ?? null },
                outputFormat: request.output_format ?? "auto",
                onText: () => {
                  if (streaming) throw new Fault("output", "Text output cannot be streamed");
                  text = true;
                },
                signal: departure.signal,
              },
              true,
            );
            if (answer.kind === "unary") {
              if (text && typeof answer.value !== "string")
                throw new Fault("output", "Text output must be a string");
              return Stream.succeed<InvocationFrame>({ kind: "result", value: answer.value, text });
            }
            if (text) throw new Fault("output", "Text output cannot be streamed");
            const items = Stream.unfold(undefined, () =>
              answer.next.pipe(
                Effect.map((item) =>
                  item.done === true
                    ? undefined
                    : [{ kind: "item", value: item.value } as const, undefined],
                ),
              ),
            );
            return Stream.concat(
              Stream.succeed<InvocationFrame>({ kind: "stream" }),
              Stream.concat(items, Stream.succeed<InvocationFrame>({ kind: "end" })),
            );
          }),
        );
        return body.pipe(
          Stream.map((frame) => {
            const packet = render(frame);
            if (frame.kind === "stream") streaming = true;
            return packet;
          }),
          Stream.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Stream.empty
              : Stream.fromEffect(
                  Effect.sync(() =>
                    render({
                      kind: "error",
                      error: failure(failureValue(cause)),
                      streaming,
                    }),
                  ),
                ),
          ),
        );
      }),
    );
  }

  return {
    invoke,
    beginDrain() {
      draining = true;
      if (active.size === 0) Deferred.doneUnsafe(empty, Effect.void);
    },
    drained: Deferred.await(empty),
  };
}

import { resolve } from "node:path";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Stream from "effect/Stream";

import { botlakeServices } from "../compat-r1.ts";
import { requireValue } from "../core/json.ts";
import { failureValue, runLakeEffect } from "./effect-bridge.ts";
import {
  decodeWorkerLaunch,
  decodeWorkerRequest,
  failure,
  pooledFrame,
  type WorkerReply,
} from "./protocol.ts";
import { Runtime, startRuntime, stopRuntime } from "./runtime.ts";
import { wireDispatcher } from "./wire-dispatch.ts";
import { readWorkspace } from "./workspace-config.ts";

interface Exchange {
  readonly fiber: Fiber.Fiber<void>;
  readonly gate: { credit: Deferred.Deferred<void> };
}

const serve = Effect.fnUntraced(function* (port: MessagePort, launch: unknown) {
  const data = yield* decodeWorkerLaunch(launch);
  const send = (reply: WorkerReply) => {
    port.postMessage(reply);
  };
  const stop = Deferred.makeUnsafe<void, unknown>();
  const runtime = new Runtime({
    database: resolve(data.workspace, ".botlake/world.db"),
    workspace: data.workspace,
    env: data.env,
    ...botlakeServices(data.botlakeSocket, data.workspace),
    onFatal(error) {
      Deferred.doneUnsafe(stop, Effect.fail(error));
    },
  });
  const dispatcher = wireDispatcher(runtime);
  const fibers = yield* FiberSet.make<void>();
  const run = yield* FiberSet.runtime(fibers)();
  const active = new Map<string, Exchange>();
  const report = (cause: Cause.Cause<unknown>) =>
    Effect.sync(() => {
      if (!Cause.hasInterruptsOnly(cause))
        Deferred.doneUnsafe(stop, Effect.fail(failureValue(cause)));
    });
  const receive = (raw: unknown) => {
    run(
      Effect.gen(function* () {
        const message = yield* decodeWorkerRequest(raw);
        if (message.kind === "stop") {
          Deferred.doneUnsafe(stop, Effect.void);
          return;
        }
        const current = active.get(message.dispatch);
        if (message.kind === "cancel") {
          current?.fiber.interruptUnsafe();
          return;
        }
        if (message.kind === "credit") {
          if (current !== undefined) Deferred.doneUnsafe(current.gate.credit, Effect.void);
          return;
        }
        if (Deferred.isDoneUnsafe(stop)) return;
        if (current !== undefined) throw new Error("Duplicate worker dispatch");
        const { dispatch, request } = message;
        const gate = { credit: Deferred.makeUnsafe<void>() };
        const fiber = yield* FiberSet.run(
          fibers,
          dispatcher
            .invoke(dispatch, request, (frame) => ({
              kind: "frame" as const,
              dispatch,
              frame: pooledFrame(request.request_id, frame),
              terminal: frame.kind === "result" || frame.kind === "end" || frame.kind === "error",
            }))
            .pipe(
              Stream.runForEach((packet) =>
                Effect.suspend(() => {
                  send(packet);
                  if (packet.terminal) return Effect.void;
                  return Deferred.await(gate.credit).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        gate.credit = Deferred.makeUnsafe<void>();
                      }),
                    ),
                  );
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  active.delete(dispatch);
                }),
              ),
              Effect.catchCause(report),
            ),
          { startImmediately: false },
        );
        active.set(dispatch, { fiber, gate });
      }).pipe(Effect.catchCause(report)),
    );
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      port.on("message", receive);
    }),
    () =>
      Effect.sync(() => {
        port.off("message", receive);
      }),
  );
  run(
    Effect.gen(function* () {
      const { extensions, info } = yield* readWorkspace(data.workspace);
      if (Deferred.isDoneUnsafe(stop)) return;
      yield* runtime[startRuntime](extensions);
      if (!Deferred.isDoneUnsafe(stop)) send({ kind: "ready", info });
    }).pipe(Effect.catchCause(report)),
  );

  const outcome = yield* Effect.exit(Deferred.await(stop));
  dispatcher.beginDrain();
  const cleanup = yield* Effect.exit(runtime[stopRuntime]());
  if (Exit.isFailure(outcome)) {
    send({ kind: "fatal", error: failure(failureValue(outcome.cause)) });
  } else {
    send({
      kind: "stopped",
      error: Exit.isFailure(cleanup) ? failure(failureValue(cleanup.cause)) : null,
    });
  }
});

const port = requireValue(parentPort, "Workspace entry must run in a Worker");
await runLakeEffect(
  Effect.scoped(serve(port, workerData)).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        port.close();
      }),
    ),
  ),
);

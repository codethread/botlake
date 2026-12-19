import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import { Fault } from "../core/json.ts";
import { failureValue, runLakeEffect } from "./effect-bridge.ts";
import {
  failure,
  readControl,
  readInvocation,
  readLaunch,
  requestLimit,
  standaloneFrame,
} from "./protocol.ts";
import { Runtime, startRuntime, stopRuntime } from "./runtime.ts";
import { wireDispatcher } from "./wire-dispatch.ts";
import { lakeWireVersion, readLakeDefinition } from "./workspace-config.ts";

type Launch = Effect.Success<ReturnType<typeof readLaunch>>;
type Dispatch = ReturnType<typeof wireDispatcher>["invoke"];
interface RunnerPort {
  readonly control: Stream.Stream<string, unknown>;
  send(message: object): void;
  listen(dispatch: Dispatch): Effect.Effect<Effect.Effect<void, unknown>, unknown>;
}

const serve = Effect.fnUntraced(function* (launch: Launch, port: RunnerPort) {
  let phase: "prepare" | "activate" | "drain" = "prepare";
  let runtime: Runtime | undefined;
  let close: Effect.Effect<void, unknown> = Effect.void;
  let finishAdmitted: Effect.Effect<void> | undefined;
  const fatal = Deferred.makeUnsafe<never, Error>();

  const outcome = yield* Effect.exit(
    Effect.gen(function* () {
      const { config, info } = yield* readLakeDefinition(launch.workspace);
      port.send({
        kind: "prepared",
        wire_version: lakeWireVersion,
        name: config.name,
        core_version: info.coreVersion,
      });
      phase = "activate";
      let finishMs = 5_000;
      let dispatcher: ReturnType<typeof wireDispatcher> | undefined;
      yield* port.control.pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (line) {
            const control = yield* readControl(line);
            if (control.generation !== launch.generation)
              throw new Error("Control generation mismatch");
            if (control.kind === "drain") {
              if (phase !== "drain") throw new Error("drain is only valid after ready");
              finishMs = control.finish_ms;
              return true;
            }
            if (phase !== "activate") throw new Error("activate is only valid after prepared");
            const lake = new Runtime({
              database: resolve(launch.workspace, ".botlake/world.db"),
              workspace: launch.workspace,
              env: launch.env,
              botlakeSocket: launch.botlakeSocket,
              onFatal(error) {
                Deferred.doneUnsafe(fatal, Effect.fail(error));
              },
            });
            runtime = lake;
            yield* lake[startRuntime](config.extensions);
            dispatcher = wireDispatcher(lake);
            close = yield* port.listen(dispatcher.invoke);
            phase = "drain";
            port.send({ kind: "ready", info });
            return false;
          }),
        ),
        Stream.takeUntil((drain) => drain),
        Stream.runDrain,
        (control) => Effect.raceFirst(control, Deferred.await(fatal)),
      );
      if (dispatcher !== undefined) {
        dispatcher.beginDrain();
        finishAdmitted = Effect.asVoid(Effect.timeoutOption(dispatcher.drained, finishMs));
      }
    }),
  );
  const stopped = yield* Effect.exit(
    runtime === undefined ? Effect.void : runtime[stopRuntime](finishAdmitted),
  );
  const unbound = yield* Effect.exit(close);
  const errors = [outcome, stopped, unbound].flatMap((exit) =>
    Exit.isFailure(exit) ? [failureValue(exit.cause)] : [],
  );
  if (errors.length > 0) {
    port.send({
      kind: "failed",
      phase,
      error: failure(
        errors.length === 1 ? errors[0] : new AggregateError(errors, "Runner and cleanup failed"),
      ),
    });
    return 1;
  }
  port.send({ kind: "stopped" });
  return 0;
});

// fd 4 is inherited and stays open until exit. fd 3 carries only lifecycle replies.
const configuration = await runLakeEffect(readLaunch(process.env["BOTLAKE_LAUNCH"]));
process.exit(
  await runLakeEffect(
    serve(configuration, {
      control: controlLines(Bun.stdin.stream()),
      send(message) {
        writeFileSync(
          3,
          `${JSON.stringify({ v: lakeWireVersion, generation: configuration.generation, ...message })}\n`,
        );
      },
      listen: (dispatch) => listen(configuration, dispatch),
    }),
  ),
);

function listen(launch: Launch, dispatch: Dispatch) {
  return Effect.sync(() => {
    const listener = Bun.serve({
      unix: launch.socket,
      idleTimeout: 0,
      fetch(request) {
        if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/invoke")
          return Response.json(failure(new Fault("request", "Unknown lake endpoint")), {
            status: 404,
          });
        return runLakeEffect(
          Effect.gen(function* () {
            const raw = yield* Stream.runFold(
              readBytes(request.body),
              () => ({ bytes: 0, chunks: [] as Uint8Array[] }),
              (acc, chunk) => {
                acc.bytes += chunk.byteLength;
                if (acc.bytes > requestLimit)
                  throw new Fault(
                    "request-too-large",
                    `Invocation request exceeds ${requestLimit} bytes`,
                  );
                acc.chunks.push(chunk);
                return acc;
              },
            );
            const input = yield* readInvocation(
              new TextDecoder().decode(Buffer.concat(raw.chunks, raw.bytes)),
            );
            if (input.workspace !== launch.workspace || input.generation !== launch.generation)
              throw new Fault("generation", "Invocation generation does not match the live lake");
            const id = input.invocation_id ?? input.request_id;
            const frames = dispatch(
              id,
              input,
              (frame) => standaloneFrame(id, frame),
              request.signal,
            );
            return new Response(Stream.toReadableStream(frames), {
              headers: { "content-type": "application/x-ndjson" },
            });
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(Response.json(failure(failureValue(cause)), { status: 400 })),
            ),
          ),
        );
      },
    });
    return Effect.tryPromise((_signal) => listener.stop(true));
  });
}

function readBytes(stream: ReadableStream<Uint8Array> | null) {
  return stream === null
    ? Stream.empty
    : Stream.fromReadableStream({
        evaluate: () => stream,
        onError: (error) => error,
      });
}

function controlLines(stdin: ReadableStream<Uint8Array>) {
  return Stream.suspend(() => {
    const decoder = new TextDecoder();
    let buffered = "";
    return readBytes(stdin).pipe(
      Stream.flatMap((chunk) => {
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        if (buffered.length > 1024 * 1024 || lines.some((line) => line.length > 1024 * 1024))
          throw new Error("Control line exceeds 1 MiB");
        return Stream.fromIterable(lines);
      }),
    );
  });
}

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { jsonSchema, type Json } from "../core/json.ts";
import type { EventFrame } from "./events.ts";
import { PeerFault } from "./peer-fault.ts";
import { openPeerSocket, type PeerRequest } from "./peer-socket.ts";

const defaultTimeoutMs = 30_000;
const peerTimeout = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(2_147_483_647),
);
const exit = Schema.Struct({
  code: Schema.mutableKey(Schema.Finite),
  signal: Schema.mutableKey(Schema.NullOr(Schema.String)),
});
const fact = Schema.Struct({
  handle: Schema.mutableKey(Schema.String),
  owner: Schema.mutableKey(Schema.String),
  key: Schema.mutableKey(Schema.String),
  phase: Schema.mutableKey(Schema.Literals(["starting", "running", "terminal"])),
  output: Schema.mutableKey(
    Schema.Struct({
      stdout_ref: Schema.mutableKey(Schema.String),
      stderr_ref: Schema.mutableKey(Schema.String),
    }),
  ),
  exit: Schema.mutableKey(Schema.optional(exit)),
  cancellation: Schema.mutableKey(
    Schema.optional(
      Schema.Struct({
        reason: Schema.mutableKey(Schema.String),
        stop: Schema.mutableKey(Schema.String),
        observed_exit: Schema.mutableKey(Schema.optional(Schema.NullOr(exit))),
      }),
    ),
  ),
  launch_failure: Schema.mutableKey(
    Schema.optional(Schema.Struct({ message: Schema.mutableKey(Schema.String) })),
  ),
});
const facts = Schema.mutable(Schema.Array(fact));
const route = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  name: Schema.mutableKey(Schema.String),
});

const wireError = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  details: Schema.optionalKey(jsonSchema),
  type: Schema.optionalKey(Schema.String),
});
const refused = Schema.Struct({ ok: Schema.Literal(false), error: wireError });
const streaming = Schema.Struct({ stream: Schema.Literal(true) });
const unaryFrame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), result: jsonSchema }),
    refused,
    streaming,
  ]),
);
const watchFrame = Schema.fromJsonString(
  Schema.Union([
    streaming,
    Schema.Struct({
      type: Schema.Literal("ready"),
      events: Schema.mutable(Schema.Array(Schema.String)),
    }),
    Schema.Struct({
      type: Schema.Literal("event"),
      event: Schema.String,
      at: Schema.Finite,
      data: jsonSchema,
    }),
    Schema.Struct({ done: Schema.Literal(true), success: Schema.Literal(true) }),
    Schema.Struct({ done: Schema.Literal(true), success: Schema.Literal(false), error: wireError }),
    refused,
  ]),
);

export interface ProcessSpec {
  owner: string;
  key: string;
  command: string[];
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  stdin?: string | undefined;
}

export type ProcessFact = typeof fact.Type;

interface PeerOptions {
  /** Forward only this explicit identity. Background calls are anonymous by default. */
  readonly identity?: string | undefined;
  /** Relative request deadline in milliseconds; defaults to 30 seconds. */
  readonly timeoutMs?: number | undefined;
}

export interface Peers {
  resolve(workspace: string, options?: PeerOptions): Effect.Effect<typeof route.Type, PeerFault>;
  call(
    workspace: string,
    op: string,
    input: Json,
    options?: PeerOptions,
  ): Effect.Effect<Schema.Json, PeerFault>;
  /** Live committed notifications. Wait for ready, then refetch. Reconnection belongs to the caller. */
  watch(workspace: string, events: string[]): Stream.Stream<EventFrame, PeerFault>;
}

export interface Processes {
  launch(spec: ProcessSpec): Effect.Effect<ProcessFact, PeerFault>;
  get(handle: string): Effect.Effect<ProcessFact, PeerFault>;
  listOwned(owner: string): Effect.Effect<ProcessFact[], PeerFault>;
  cancel(handle: string, owner: string, key: string): Effect.Effect<ProcessFact, PeerFault>;
  acknowledge(handle: string, owner: string, key: string): Effect.Effect<void, PeerFault>;
}

/** The socket and caller workspace are fixed once for this lake. No method replays a request. */
export function createPeerCustody(
  socket: string,
  workspace: string,
): { peers: Peers; processes: Processes } {
  function request(operation: string, target: string, payload: Json) {
    return requestPeer(socket, { operation, workspace: target, cwd: workspace, payload });
  }

  const timed = Effect.fnUntraced(function* <A>(
    operation: string,
    options: PeerOptions | undefined,
    work: (timeoutMs: number) => Effect.Effect<A, PeerFault>,
  ) {
    const timeoutMs = yield* Schema.decodeEffect(peerTimeout)(
      options?.timeoutMs ?? defaultTimeoutMs,
    ).pipe(
      Effect.mapError(({ message }) => new PeerFault({ code: "deadline", message, details: null })),
    );
    return yield* work(timeoutMs).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new PeerFault({
              code: "deadline",
              message: `Peer request deadline exceeded: ${operation}`,
              details: null,
            }),
          ),
      }),
    );
  });

  function control(operation: string, payload: Json) {
    return requestPeer(
      socket,
      { operation, workspace, cwd: workspace, payload },
      (error) =>
        new PeerFault({ code: "botlake", message: "Botlake request failed", details: error }),
    );
  }
  function get(handle: string) {
    return control("process.get", { handle }).pipe(Effect.flatMap((value) => decode(fact, value)));
  }
  function selected(handle: string, key: string) {
    // The daemon checks owner with the mutation. Wire v1 has no key field for these operations.
    return get(handle).pipe(
      Effect.flatMap((value) =>
        value.key === key
          ? Effect.void
          : Effect.fail(
              new PeerFault({ code: "custody", message: "Process key mismatch", details: null }),
            ),
      ),
    );
  }

  return {
    peers: {
      resolve: (target, options) =>
        timed("lake-resolve", options, () => request("lake-resolve", target, {})).pipe(
          Effect.flatMap((value) => decode(route, value)),
        ),
      call: (target, name, input, options) =>
        timed("invoke", options, (timeoutMs) =>
          request("invoke", target, {
            name,
            input,
            timeout_ms: timeoutMs,
            ...(options?.identity === undefined ? {} : { identity: options.identity }),
          }),
        ),
      watch(target, events) {
        return Stream.scoped(
          Stream.fromPull(
            openPeerSocket(socket, {
              operation: "invoke",
              workspace: target,
              cwd: workspace,
              payload: { name: "events", input: { command: "stream", events } },
            }).pipe(
              Effect.map(({ line }) =>
                Effect.gen(function* () {
                  for (;;) {
                    const frame = yield* decode(watchFrame, yield* line);
                    if ("stream" in frame) continue;
                    if ("type" in frame) return [frame] as const;
                    if ("error" in frame) return yield* refusal(frame.error);
                    return yield* new PeerFault({
                      code: "peer",
                      message: "Peer event stream ended; reconnect and refetch",
                      details: null,
                    });
                  }
                }),
              ),
            ),
          ),
        );
      },
    },
    processes: {
      launch: (spec) =>
        control("process.launch", {
          owner: spec.owner,
          key: spec.key,
          launch_spec: {
            argv: spec.command,
            cwd: spec.cwd ?? workspace,
            env: spec.env ?? {},
            ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
          },
        }).pipe(Effect.flatMap((value) => decode(fact, value))),
      get,
      listOwned: (owner) =>
        control("process.list-owned", { owner }).pipe(
          Effect.flatMap((value) => decode(facts, value)),
        ),
      cancel: (handle, owner, key) =>
        selected(handle, key).pipe(
          Effect.andThen(control("process.cancel", { handle, owner })),
          Effect.flatMap((value) => decode(fact, value)),
        ),
      acknowledge: (handle, owner, key) =>
        selected(handle, key).pipe(
          Effect.andThen(control("process.acknowledge", { handle, owner })),
          Effect.asVoid,
        ),
    },
  };
}

/** Eval's unary caller supplies its own cwd and deadline. */
export const requestPeer = Effect.fnUntraced(function* (
  socket: string,
  request: PeerRequest,
  onRefused: (error: typeof wireError.Type) => PeerFault = refusal,
) {
  const { line } = yield* openPeerSocket(socket, request);
  const frame = yield* decode(unaryFrame, yield* line);
  if ("stream" in frame)
    return yield* new PeerFault({
      code: "stream",
      message: "Single-result requests do not support stream operations",
      details: null,
    });
  if (!frame.ok) return yield* onRefused(frame.error);
  return frame.result;
}, Effect.scoped);

// -- Private helpers --

function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      ({ message }) =>
        new PeerFault({
          code: "transport",
          message: `Invalid Botlake response: ${message}`,
          details: null,
        }),
    ),
  );
}

function refusal(error: typeof wireError.Type): PeerFault {
  return new PeerFault({
    code: error.code,
    message: error.message,
    details: error.details ?? null,
  });
}

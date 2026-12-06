import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { LakeStreamLost } from "../../src/ports/lake-stream-lost.ts";
import { LakeRequestFailed, type LakeTransport } from "../../src/ports/lake-transport.ts";

/** One exchange the fake received. The test plays the lake through it. */
export interface FakeExchange {
  readonly socket: string;
  readonly body: string;
  /** True once the caller's scope has closed. That aborts the exchange as a real one would. */
  readonly closed: boolean;
  push(chunk: string): void;
  end(): void;
  /** Ends the reply as a lake death would, after what was pushed. */
  lose(cause?: unknown): void;
}

export interface FakeLakeTransport extends LakeTransport {
  readonly exchanges: readonly FakeExchange[];
}

/**
 * In-memory `LakeTransport`. `answer` runs before headers: fail it to reject or fail before headers,
 * or never finish it to stay quiet; succeeding opens a reply the test feeds through the exchange.
 */
export function fakeLakeTransport(
  answer: (exchange: FakeExchange) => Effect.Effect<void, LakeRequestFailed> = () => Effect.void,
): FakeLakeTransport {
  const exchanges: FakeExchange[] = [];
  const encoder = new TextEncoder();
  return {
    exchanges,
    post: (socket, body) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Uint8Array, LakeStreamLost | Cause.Done>();
        const aborted = yield* Deferred.make<true>();
        let closed = false;
        const exchange: FakeExchange = {
          socket,
          body: new TextDecoder().decode(body),
          get closed() {
            return closed;
          },
          push(chunk) {
            Effect.runSync(Queue.offer(queue, encoder.encode(chunk)));
          },
          end() {
            Effect.runSync(Queue.end(queue));
          },
          lose(cause = "lake exited") {
            Effect.runSync(Queue.fail(queue, new LakeStreamLost({ cause })));
          },
        };
        exchanges.push(exchange);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }).pipe(
            Effect.andThen(Deferred.succeed(aborted, true)),
            Effect.andThen(Queue.fail(queue, new LakeStreamLost({ cause: "aborted" }))),
          ),
        );
        yield* Effect.raceFirst(
          answer(exchange),
          Deferred.await(aborted).pipe(
            Effect.andThen(new LakeRequestFailed({ message: "lake request failed: aborted" })),
          ),
        );
        return Stream.fromQueue(queue);
      }),
  };
}

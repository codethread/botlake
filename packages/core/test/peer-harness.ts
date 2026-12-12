import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { projectPeerCustody } from "../src/compat-r1.ts";
import {
  makeForeignOwner,
  startForeignMethod,
  startForeignStream,
} from "../src/runtime/foreign.ts";
import { createPeerCustody } from "../src/runtime/peer-custody.ts";

/** Real sockets and foreign waits run in the blackbox suite, not Core's unit test budget. */
export function peerHarness(socket: string, workspace: string) {
  const services = createPeerCustody(socket, workspace);
  return {
    ...services,
    legacy: projectPeerCustody(services),
    run: Effect.runPromise,
    items: Stream.toAsyncIterable,
  };
}

export async function foreignHarness(reason: Error) {
  const runtime = ManagedRuntime.make(TestClock.layer());
  // The protocol fixture supplies its own clock; production owners must supply their deadline.
  let deadline: bigint | undefined;
  const remainingGrace = Clock.monotonicTimeNanos.pipe(
    Effect.map((now) => {
      deadline ??= now + 2_000_000_000n;
      return Duration.nanos(deadline > now ? deadline - now : 0n);
    }),
  );
  const reports: unknown[] = [];
  const firstReport = Promise.withResolvers<void>();
  const options = (label: string) => ({
    label,
    remainingGrace,
    reason: () => reason,
    report: (failure: unknown) =>
      Effect.sync(() => {
        reports.push(failure);
        firstReport.resolve();
      }),
  });
  return {
    reports,
    firstReport: firstReport.promise,
    advance: (ms: number) => runtime.runPromise(TestClock.adjust(ms)),
    dispose: () => runtime.dispose(),
    async scope(label: string) {
      const scope = Scope.makeUnsafe();
      const owner = await runtime.runPromise(
        Scope.provide(scope)(makeForeignOwner(options(label))),
      );
      return {
        close: () => runtime.runPromise(Scope.close(scope, Exit.void)),
        revoke: owner.revoke,
        async iterator(source: (signal: AbortSignal) => AsyncIterable<number>) {
          const job = await runtime.runPromise(startForeignStream(owner, source, (error) => error));
          const sourceStream = Stream.toAsyncIterable(job.stream);
          return {
            items: sourceStream[Symbol.asyncIterator](),
            settled: () => runtime.runPromise(job.settled),
            returned: () => runtime.runPromise(job.returned),
          };
        },
        async method(run: (signal: AbortSignal) => Promise<number>) {
          const job = await runtime.runPromise(startForeignMethod(owner, run, (error) => error));
          return {
            result: () => runtime.runPromise(job.result),
            settled: () => runtime.runPromise(job.settled),
          };
        },
      };
    },
  };
}

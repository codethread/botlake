import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import type { Env, ExitStatus } from "../../src/domain/lake/member.ts";
import type { DrainReason } from "../../src/domain/wire/client.ts";
import type { LakeReply } from "../../src/domain/wire/lake.ts";
import { LakeHost, type LakeHostPort, type MemberExit } from "../../src/ports/lake-host.ts";
import { TestFailure } from "./failure.ts";

type Control = { kind: "activate" } | { kind: "drain"; reason: DrainReason; finishMs: number };

interface FakeRunner {
  readonly workspace: string;
  readonly env: Env;
  readonly generation: string;
  readonly control: Effect.Effect<Control, Cause.Done>;
  readonly reply: (line: LakeReply) => Effect.Effect<boolean>;
  readonly endReplies: Effect.Effect<boolean>;
  readonly failReplies: (error: Error) => Effect.Effect<boolean>;
  readonly exit: (status: MemberExit) => Effect.Effect<void>;
}

/** Test-side runner handles script reply, EOF and exit independently, under the caller's clock. */
export const makeFakeLakeHost = Effect.gen(function* () {
  const starts = yield* Queue.unbounded<FakeRunner>();
  let id = 0;
  const host: LakeHostPort = {
    start: (workspace, env) =>
      Effect.gen(function* () {
        const pid = ++id;
        const generation = pid.toString(16).padStart(32, "0");
        const replies = yield* Queue.unbounded<LakeReply, Cause.Done | Error>();
        const controls = yield* Queue.unbounded<Control, Cause.Done>();
        const exited = yield* Deferred.make<MemberExit>();
        let reaped: ExitStatus | undefined;
        const exit = (status: MemberExit) =>
          Effect.gen(function* () {
            reaped ??= { code: status.code, signal: status.signal };
            yield* Queue.end(controls);
            yield* Queue.end(replies);
            yield* Deferred.succeed(exited, status);
          });
        const kill = exit({
          code: null,
          signal: "SIGKILL",
          phase: "discard",
          forced: true,
          lease: "available",
          logPath: null,
        });
        yield* Effect.addFinalizer(() => kill);
        yield* Queue.offer(starts, {
          workspace,
          env,
          generation,
          control: Queue.take(controls),
          reply: (line) => Queue.offer(replies, line),
          endReplies: Queue.end(replies),
          failReplies: (error) => Queue.fail(replies, error),
          exit,
        });
        const send = (command: Control) =>
          Queue.offer(controls, command).pipe(
            Effect.flatMap((sent) =>
              sent ? Effect.void : Effect.fail(new TestFailure("member control input closed")),
            ),
          );
        return {
          pid,
          generation,
          socket: `/fake/l-${generation}.sock`,
          kill,
          activate: send({ kind: "activate" }),
          drain: (reason, finishMs) =>
            send({ kind: "drain", reason, finishMs }).pipe(
              Effect.andThen(Queue.end(controls)),
              Effect.asVoid,
            ),
          nextReply: Queue.take(replies).pipe(
            Effect.catchIf(Cause.isDone, () => Effect.succeed(null)),
          ),
          awaitReaped: Effect.asVoid(Deferred.await(exited)),
          exited: Deferred.await(exited),
          reaped: () => reaped,
        };
      }),
  };
  return { layer: Layer.succeed(LakeHost, host), nextRunner: Queue.take(starts) };
});

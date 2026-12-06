/* oxlint-disable import/max-dependencies -- Effect is imported module by module, as the plan requires, and each counts. */
/**
 * The member interpreter. It owns the registry, applies each member event in one synchronous step
 * together with the registry change it implies, and executes the commands the machine chooses.
 * Asynchronous results come back as events carrying their generation, so a result for a
 * generation that has moved on is dropped by the machine.
 *
 * Lifecycle requests run under one lock, held by the caller for the whole request as Go holds its
 * lifecycle mutex. Recovery takes the same lock. Reads, admission and `process.*` never take it.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type {
  Env,
  ExitStatus,
  MemberCommand,
  MemberSnapshot,
  MemberState,
  Operation,
  Outcome,
  Step,
} from "../domain/lake/member.ts";
import {
  apply,
  beginShutdown,
  emptyRegistry,
  member,
  published,
  type Member,
  type Registry,
  type RegistryEvent,
} from "../domain/lake/registry.ts";
import type { DrainReason } from "../domain/wire/client.ts";
import type { HostedMember, LakeHostPort } from "../ports/lake-host.ts";
import type { WorkspaceCustodies } from "../ports/workspace-custodies.ts";
import { inspectIdentity, inspectPath, inspectionSampleLimit } from "./inspection-limits.ts";
import { invocationInspection } from "./invocation-inspection.ts";

export interface MembersOptions {
  readonly host: LakeHostPort;
  readonly custody: WorkspaceCustodies;
  /** An essential fiber failed. The supervisor cannot vouch for its state any more. */
  readonly fatal: (cause: Cause.Cause<unknown>) => void;
}

/** A lifecycle request's answer, with the member as published when it settled. */
export interface Settled {
  readonly outcome: Outcome;
  readonly member: Member | undefined;
}

type InvocationInspection = ReturnType<typeof invocationInspection>;

export type Admission =
  | {
      readonly admitted: true;
      readonly invocationId: string;
      readonly socket: string;
      readonly diagnostics: ReturnType<InvocationInspection["admit"]>;
    }
  | { readonly admitted: false; readonly reason: DrainReason };

const transitionLimit = 16;

type Transition = {
  readonly at: number;
  readonly generation: string | null;
  readonly from: MemberState;
  readonly to: MemberState;
  readonly event: RegistryEvent["type"];
};

type LastExit = Pick<ExitStatus, "code" | "signal"> & {
  readonly at: number;
  readonly generation: string;
};

type MemberInspection = {
  readonly path: string;
  readonly name: string | null;
  readonly state: MemberState;
  readonly generation: string | null;
  readonly pid: number | null;
  readonly recoveries: number;
  readonly lastExit: LastExit | null;
  readonly transitions: readonly Transition[];
};

export type LifecycleRequest = Extract<
  RegistryEvent,
  { readonly type: "START" | "STOP" | "RESTART" }
>;

export interface Members {
  readonly registry: () => Registry;
  /** Runs `effect` holding the lifecycle lock. */
  readonly locked: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Applies a lifecycle request and waits for it to settle; undefined when the member's state
   * refuses it. The caller holds the lifecycle lock.
   */
  readonly request: (
    path: string,
    event: LifecycleRequest,
    requestId?: string,
  ) => Effect.Effect<Settled | undefined>;
  /**
   * Admits one invocation to a published member, or says why not; undefined when the member is
   * no longer the one resolved. `onDrain` is told, before the drain line is written, that the
   * member stopped admitting.
   */
  readonly admit: (
    found: Member,
    requestId: string,
    onDrain: (reason: DrainReason) => void,
  ) => Admission | undefined;
  readonly streaming: (found: Member, invocationId: string) => void;
  readonly settled: (found: Member, invocationId: string) => void;
  /** Refuses later starts and recoveries, and lets exits remove their members. */
  readonly beginShutdown: () => void;
  /** Stops every ready member in parallel. The caller holds the lifecycle lock. */
  readonly stopAll: Effect.Effect<void>;
  /** Each member's state, for logs. */
  readonly describe: () => readonly object[];
  /** Diagnostic metadata only; does not take the lifecycle lock. */
  readonly inspect: () => {
    readonly memberCount: number;
    readonly membersOmitted: number;
    readonly members: readonly MemberInspection[];
    readonly invocations: ReturnType<InvocationInspection["inspect"]>;
  };
}

/** One spawned process of a member, from SPAWNED until its release. */
interface Generation {
  readonly id: string;
  readonly hosted: HostedMember;
  /** Closing it discards the process and awaits its exit and cleanup. */
  readonly scope: Scope.Closeable;
  readonly timers: Fiber.Fiber<void>[];
  exitFed: boolean;
}

/** What the interpreter keeps for one member path beside its snapshot. */
interface Runtime {
  current: Generation | undefined;
  /**
   * Completes once the last discarded generation has been released. A spawn waits for it, so a
   * replacement never races its predecessor's lease probe or cleanup.
   */
  released: Effect.Effect<void>;
  /** The lifecycle request in progress, answered by the machine's settle command. */
  pending:
    | { readonly verdict: Deferred.Deferred<Settled>; readonly requestId?: string }
    | undefined;
  /** Relays admitted to the current generation, by invocation ID. */
  readonly relays: Map<string, (reason: DrainReason) => void>;
}

/** How long an observed exit waits for replies the runner wrote before it. */
const exitReplyGraceMs = 1000;

export const makeMembers = Effect.fnUntraced(function* (options: MembersOptions) {
  const { host, custody, fatal } = options;
  const runFork = yield* FiberSet.makeRuntime();
  const runSync = Effect.runSyncWith(yield* Effect.context());
  const lock = yield* Semaphore.make(1);
  let registry = emptyRegistry;
  // One entry per path ever started; `released` must outlive the member's registry entry.
  const runtimes = new Map<string, Runtime>();
  // Unlike the release fence, diagnostics belong only to members still in the registry.
  const histories = new Map<string, { transitions: Transition[]; lastExit: LastExit | null }>();
  const invocationDiagnostics = invocationInspection();

  // A supervisor scope that closes with live members, as on a startup failure, discards them.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      runtimes.values(),
      (runtime) =>
        runtime.current === undefined ? Effect.void : Scope.close(runtime.current.scope, Exit.void),
      { concurrency: "unbounded", discard: true },
    ),
  );

  const log = (level: "info" | "warning" | "error", message: string, fields: object) => {
    runSync(
      (level === "info"
        ? Effect.logInfo(message)
        : level === "warning"
          ? Effect.logWarning(message)
          : Effect.logError(message)
      ).pipe(Effect.annotateLogs({ ...fields })),
    );
  };

  /** Every forked fiber is observed: a failure other than interruption is fatal. */
  const fork = (label: string, effect: Effect.Effect<void, unknown>) =>
    runFork(
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logFatal(`essential fiber failed: ${label}`, cause).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    fatal(cause);
                  }),
                ),
              ),
        ),
      ),
    );

  const runtimeOf = (path: string): Runtime => {
    let runtime = runtimes.get(path);
    if (runtime === undefined) {
      runtime = {
        current: undefined,
        released: Effect.void,
        pending: undefined,
        relays: new Map(),
      };
      runtimes.set(path, runtime);
    }
    return runtime;
  };

  /** Applies one event, logs a state change and executes the commands, without yielding. */
  const applyEvent = (path: string, event: RegistryEvent): Step => {
    const before = registry.members.get(path);
    const applied = apply(registry, path, event);
    registry = applied.registry;
    const { step } = applied;
    if (!step.accepted) return step;
    const after = step.snapshot;
    // A generation that ended in this step is still the one its logs are about.
    const generation =
      generationOf(after) ?? (before === undefined ? undefined : generationOf(before));
    const changed = before?.value !== after.value;
    const from = before?.value ?? "stopped";
    if (after.value === "stopped") histories.delete(path);
    else if (changed || event.type === "EXIT") {
      const history = histories.get(path) ?? { transitions: [], lastExit: null };
      const at = Date.now();
      if (event.type === "EXIT") {
        history.lastExit = {
          at,
          generation: inspectIdentity(event.generation),
          code: event.status.code,
          signal: event.status.signal === null ? null : inspectIdentity(event.status.signal),
        };
      }
      if (changed) {
        if (history.transitions.length === transitionLimit) history.transitions.shift();
        history.transitions.push({
          at,
          generation: generation === undefined ? null : inspectIdentity(generation),
          from,
          to: after.value,
          event: event.type,
        });
      }
      histories.set(path, history);
    }
    if (changed)
      log("info", "lake transition", {
        request_id: runtimes.get(path)?.pending?.requestId,
        member: path,
        generation,
        from,
        to: after.value,
        event: event.type,
      });
    for (const command of step.commands) execute(path, command, generation);
    return step;
  };

  // A defect during mutation can leave the registry and the running generation out of sync.
  // Events arrive from both request handlers and supervised fibers; fence either origin.
  const feed = (path: string, event: RegistryEvent): Step => {
    try {
      return applyEvent(path, event);
    } catch (error) {
      fatal(Cause.die(error));
      throw error;
    }
  };

  const feedExit = (path: string, generation: Generation, status: ExitStatus) => {
    if (generation.exitFed) return;
    generation.exitFed = true;
    feed(path, { type: "EXIT", generation: generation.id, status });
  };

  const live = (runtime: Runtime, generation: string) =>
    runtime.current?.id === generation ? runtime.current : undefined;

  const execute = (path: string, command: MemberCommand, current: string | undefined): void => {
    const runtime = runtimeOf(path);
    const fields = {
      request_id: runtime.pending?.requestId,
      member: path,
      generation: "generation" in command ? command.generation : current,
    };
    switch (command.type) {
      case "spawn":
        spawn(path, runtime, command.env, command.operation);
        break;
      case "arm": {
        const generation = live(runtime, command.generation);
        generation?.timers.push(
          fork(
            "deadline",
            Effect.sleep(command.ms).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  feed(path, {
                    type: "DEADLINE",
                    generation: command.generation,
                    deadline: command.deadline,
                  });
                }),
              ),
            ),
          ),
        );
        break;
      }
      case "activate": {
        const generation = live(runtime, command.generation);
        if (generation === undefined) return;
        fork(
          "activate",
          generation.hosted.activate.pipe(
            Effect.match({
              onSuccess: () => {
                feed(path, { type: "ACTIVATED", generation: generation.id });
              },
              onFailure: (error) => {
                feed(path, {
                  type: "ACTIVATE_FAILED",
                  generation: generation.id,
                  message: error.message,
                });
              },
            }),
          ),
        );
        break;
      }
      case "publish":
        log("info", "lake published", fields);
        break;
      case "withdraw":
        log("info", "lake withdrawn", fields);
        break;
      case "closeAdmission":
        for (const invocationId of command.invocations)
          runtime.relays.get(invocationId)?.(command.reason);
        break;
      case "drain": {
        const generation = live(runtime, command.generation);
        if (generation === undefined) return;
        // Go ignores this write's error; the stop deadline or the reply channel decides.
        fork(
          "drain",
          generation.hosted
            .drain(command.reason, command.finishMs)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("lake drain write failed", error).pipe(
                  Effect.annotateLogs(fields),
                ),
              ),
            ),
        );
        break;
      }
      case "kill": {
        const generation = live(runtime, command.generation);
        if (generation === undefined) return;
        // A runner we cannot signal never proves its exit and would hold the lifecycle lock
        // forever, so a failed kill is fatal rather than a logged anomaly.
        fork("kill", generation.hosted.kill.pipe(Effect.annotateLogs(fields)));
        break;
      }
      case "discard":
        release(path, runtime, command.generation);
        break;
      case "admitted":
      case "refused":
        // The admitting caller reads these from the step.
        break;
      case "settle":
        settle(path, runtime, command.operation, command.outcome, current);
        break;
      case "anomaly":
        log("warning", command.message, fields);
        break;
    }
  };

  const spawn = (path: string, runtime: Runtime, env: Env, operation: Operation) => {
    const previous = runtime.released;
    const attempt = Effect.gen(function* () {
      yield* previous;
      // Activation may launch processes, so custody exists before the lake does.
      yield* custody.open(path);
      const scope = yield* Scope.make();
      // Checked at the handoff: shutdown may have begun while the predecessor was released.
      if (registry.stopping) {
        yield* Scope.close(scope, Exit.void);
        return yield* Effect.fail(new Error("supervisor is stopping"));
      }
      const started = yield* Effect.exit(Scope.provide(scope)(host.start(path, env)));
      if (Exit.isFailure(started)) {
        yield* Scope.close(scope, started);
        return yield* Effect.failCause(started.cause);
      }
      return { hosted: started.value, scope };
    }).pipe(
      Effect.matchCause({
        onFailure: (cause) => {
          feed(path, { type: "SPAWN_FAILED", message: failureMessage(cause) });
        },
        onSuccess: ({ hosted, scope }) => {
          attach(path, runtime, hosted, scope);
        },
      }),
    );
    fork(
      operation === "recovery" ? "recovery" : "spawn",
      operation === "recovery" ? recover(path, runtime, previous, attempt) : attempt,
    );
  };

  /** One replacement per unintentional exit, under the lifecycle lock, unless shutdown began. */
  const recover = (
    path: string,
    runtime: Runtime,
    previous: Effect.Effect<void>,
    attempt: Effect.Effect<void>,
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        // A host restart can consume this exit. A later generation's exit has its own release.
        if (runtime.released !== previous || registry.members.get(path)?.value !== "recovering")
          return;
        if (registry.stopping) {
          feed(path, { type: "SPAWN_FAILED", message: "supervisor is stopping" });
          return;
        }
        const pending = Deferred.makeUnsafe<Settled>();
        runtime.pending = { verdict: pending };
        yield* attempt;
        yield* Deferred.await(pending);
      }),
    );

  const attach = (path: string, runtime: Runtime, hosted: HostedMember, scope: Scope.Closeable) => {
    const generation: Generation = {
      id: hosted.generation,
      hosted,
      scope,
      timers: [],
      exitFed: false,
    };
    runtime.current = generation;
    feed(path, { type: "SPAWNED", generation: generation.id, pid: hosted.pid });
    const repliesEnded = Deferred.makeUnsafe<void>();
    fork(
      "lake replies",
      Effect.gen(function* () {
        for (;;) {
          const next = yield* Effect.result(hosted.nextReply);
          if (Result.isFailure(next)) {
            feed(path, {
              type: "REPLY_END",
              generation: generation.id,
              error: next.failure.message,
            });
            return;
          }
          if (next.success === null) {
            feed(path, { type: "REPLY_END", generation: generation.id, error: undefined });
            return;
          }
          // A ready reply buffered before an exit we have already observed must not publish.
          // Other replies keep their own diagnostic, such as a runner's failed phase.
          const reaped = next.success.kind === "ready" ? hosted.reaped() : undefined;
          if (reaped !== undefined) feedExit(path, generation, reaped);
          feed(path, { type: "REPLY", generation: generation.id, reply: next.success });
        }
      }).pipe(Effect.ensuring(Deferred.done(repliesEnded, Exit.void))),
    );
    // Replies written before the exit are applied first, as Go reads them: a runner's failed
    // phase is its diagnostic. The reply channel closes with the process, unless a descendant
    // inherited it, so the wait is bounded.
    fork(
      "lake exit",
      hosted.exited.pipe(
        Effect.tap(() =>
          Effect.raceFirst(Deferred.await(repliesEnded), Effect.sleep(exitReplyGraceMs)),
        ),
        Effect.flatMap((exit) =>
          Effect.sync(() => {
            feedExit(path, generation, { code: exit.code, signal: exit.signal });
          }),
        ),
      ),
    );
  };

  const release = (path: string, runtime: Runtime, id: string) => {
    const generation = live(runtime, id);
    if (generation === undefined) return;
    runtime.current = undefined;
    const done = Deferred.makeUnsafe<void>();
    runtime.released = Deferred.await(done);
    fork(
      "release",
      Fiber.interruptAll(generation.timers).pipe(
        Effect.andThen(Scope.close(generation.scope, Exit.void)),
        Effect.catchCause((cause) =>
          Effect.logError("lake release failed", cause).pipe(
            Effect.annotateLogs({ member: path, generation: id }),
          ),
        ),
        Effect.ensuring(Deferred.done(done, Exit.void)),
      ),
    );
  };

  const settle = (
    path: string,
    runtime: Runtime,
    operation: Operation,
    outcome: Outcome,
    generation: string | undefined,
  ) => {
    const fields = { member: path, generation, operation, request_id: runtime.pending?.requestId };
    if (outcome.ok) log("info", `lake ${operation} settled`, fields);
    else if (operation === "recovery" && registry.stopping)
      log("info", "lake recovery abandoned: supervisor is stopping", fields);
    else if (operation === "recovery")
      log("error", `Lake recovery failed for ${path}: ${outcome.message}`, fields);
    else log("warning", `lake ${operation} failed: ${outcome.message}`, fields);
    const pending = runtime.pending;
    runtime.pending = undefined;
    if (pending !== undefined)
      Deferred.doneUnsafe(
        pending.verdict,
        Effect.succeed({ outcome, member: member(registry, path) }),
      );
  };

  const request = (path: string, event: LifecycleRequest, requestId?: string) =>
    Effect.suspend(() => {
      const runtime = runtimeOf(path);
      const pending = Deferred.makeUnsafe<Settled>();
      runtime.pending =
        requestId === undefined ? { verdict: pending } : { verdict: pending, requestId };
      if (feed(path, event).accepted) return Deferred.await(pending);
      runtime.pending = undefined;
      return Effect.undefined;
    });

  const members: Members = {
    registry: () => registry,
    locked: (effect) => lock.withPermit(effect),
    request,
    admit(found, requestId, onDrain) {
      const runtime = runtimeOf(found.path);
      const invocationId = randomId();
      runtime.relays.set(invocationId, onDrain);
      const { commands } = feed(found.path, {
        type: "ADMIT",
        generation: found.generation,
        invocationId,
        requestId,
      });
      const socket = live(runtime, found.generation)?.hosted.socket;
      let admission: Admission | undefined;
      for (const command of commands) {
        if (command.type === "admitted" && socket !== undefined)
          admission = {
            admitted: true,
            invocationId,
            socket,
            diagnostics: invocationDiagnostics.admit({
              workspace: found.path,
              generation: found.generation,
              requestId,
              invocationId,
            }),
          };
        else if (command.type === "admitted") members.settled(found, invocationId);
        else if (command.type === "refused")
          admission = { admitted: false, reason: command.reason };
      }
      if (admission?.admitted !== true) runtime.relays.delete(invocationId);
      return admission;
    },
    streaming(found, invocationId) {
      feed(found.path, { type: "STREAMING", generation: found.generation, invocationId });
    },
    settled(found, invocationId) {
      runtimeOf(found.path).relays.delete(invocationId);
      feed(found.path, { type: "SETTLED", generation: found.generation, invocationId });
    },
    beginShutdown() {
      registry = beginShutdown(registry);
    },
    stopAll: Effect.suspend(() =>
      Effect.forEach(
        published(registry),
        (found) => request(found.path, { type: "STOP", reason: "stop" }).pipe(Effect.asVoid),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(
      // A stop settles on its verdict; wait for every generation's lease probe and cleanup too.
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(runtimes.values(), (runtime) => runtime.released, { discard: true }),
        ),
      ),
    ),
    describe: () =>
      [...registry.members.values()].map(({ value, context }) => ({
        path: context.path,
        state: value,
        generation: context.generation,
        pid: context.pid,
        invocations: Object.keys(context.invocations).length,
        recoveries: context.recoveries,
      })),
    inspect: () => {
      const sample: MemberInspection[] = [];
      for (const snapshot of registry.members.values()) {
        if (sample.length === inspectionSampleLimit) break;
        const { value, context } = snapshot;
        const history = histories.get(context.path);
        if (history === undefined) throw new Error(`missing lifecycle history for ${context.path}`);
        const current = runtimes.get(context.path)?.current;
        const generation = generationOf(snapshot);
        sample.push({
          path: inspectPath(context.path),
          name: context.prepared === undefined ? null : inspectIdentity(context.prepared.name),
          state: value,
          generation: generation === undefined ? null : inspectIdentity(generation),
          pid:
            current === undefined || current.hosted.reaped() !== undefined
              ? null
              : current.hosted.pid,
          recoveries: context.recoveries,
          lastExit: history.lastExit,
          transitions: [...history.transitions],
        });
      }
      return {
        memberCount: registry.members.size,
        membersOmitted: registry.members.size - sample.length,
        members: sample,
        invocations: invocationDiagnostics.inspect(),
      };
    },
  };
  return members;
});

function generationOf(snapshot: MemberSnapshot): string | undefined {
  return snapshot.context.generation === "" ? undefined : snapshot.context.generation;
}

function failureMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

/** 32 lowercase hex digits, as Go's `randomGeneration`. */
function randomId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
}

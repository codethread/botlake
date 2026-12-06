/**
 * One lake member's lifecycle as a pure XState machine, evaluated only through `initialTransition`
 * and `transition`. Events are facts the interpreter observed, or lifecycle requests; commands are
 * data the interpreter executes. The machine alone decides the next command, so the handshake
 * order, deadlines and recovery policy live here and nowhere else.
 *
 * The machine belongs to a member, not to a process: one machine outlives each generation it
 * spawns, so a host that carries several members runs one machine per member.
 */
import { initialTransition, setup, transition, type SnapshotFrom } from "xstate";

import type { DrainReason } from "../wire/client.ts";
import { goQuote, sprint } from "../wire/go-value.ts";
import { type LakeReply, lakeWireVersion } from "../wire/lake.ts";
import { isWorkspaceName } from "./workspace.ts";

/** One budget covers both prepared and ready. */
export const startupBudgetMs = 15_000;
/** Covers the wait for the runner's answer to a drain. */
export const stopBudgetMs = 10_000;
/** The runner's budget for admitted work after a drain. */
export const drainFinishMs = 5000;

/** Variables a lake starts with; null when the caller supplied none, as Go keeps a nil map. */
export type Env = Readonly<Record<string, string>> | null;

/** How a process ended: an exit code, or the name of the signal that killed it. */
export interface ExitStatus {
  readonly code: number | null;
  readonly signal: string | null;
}

export type Deadline = "startup" | "stop";

/** The lifecycle request a settle answers. A recovery has no caller, so its outcome is logged. */
export type Operation = "start" | "restart" | "recovery" | "stop";

export type Outcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface Invocation {
  readonly requestId: string;
  readonly phase: "admitted" | "streaming";
}

export type MemberEvent =
  // Lifecycle requests, serialised by the interpreter's lifecycle lock.
  | { readonly type: "START"; readonly env: Env }
  /** Drains without a replacement; `restart-host` stops every lake with reason restart first. */
  | { readonly type: "STOP"; readonly reason: DrainReason }
  /** Drains, then starts a replacement with `env`. */
  | { readonly type: "RESTART"; readonly env: Env }
  // Facts. The host mints each generation; every later fact carries it.
  | { readonly type: "SPAWNED"; readonly generation: string; readonly pid: number }
  | { readonly type: "SPAWN_FAILED"; readonly message: string }
  | { readonly type: "ACTIVATED"; readonly generation: string }
  | { readonly type: "ACTIVATE_FAILED"; readonly generation: string; readonly message: string }
  /** `nameTaken`: another published member already uses `reply.name`. */
  | {
      readonly type: "REPLY";
      readonly generation: string;
      readonly reply: LakeReply;
      readonly nameTaken: boolean;
    }
  /** The reply channel ended: undefined for end-of-file, otherwise the read or decode error. */
  | { readonly type: "REPLY_END"; readonly generation: string; readonly error: string | undefined }
  /** `recover`: whether an unintentional exit may start a replacement, false during shutdown. */
  | {
      readonly type: "EXIT";
      readonly generation: string;
      readonly status: ExitStatus;
      readonly recover: boolean;
    }
  | { readonly type: "DEADLINE"; readonly generation: string; readonly deadline: Deadline }
  // Invocations. Admission is decided by the state the ADMIT lands in.
  | {
      readonly type: "ADMIT";
      readonly generation: string;
      readonly invocationId: string;
      readonly requestId: string;
    }
  | { readonly type: "STREAMING"; readonly generation: string; readonly invocationId: string }
  | { readonly type: "SETTLED"; readonly generation: string; readonly invocationId: string };

export type MemberCommand =
  /** Start a process for this member; the host mints the generation. */
  | { readonly type: "spawn"; readonly env: Env; readonly operation: Operation }
  /** Feed a DEADLINE for this generation after `ms`. */
  | {
      readonly type: "arm";
      readonly generation: string;
      readonly deadline: Deadline;
      readonly ms: number;
    }
  | { readonly type: "activate"; readonly generation: string }
  /** The member became visible to routing and listings. */
  | { readonly type: "publish"; readonly path: string }
  /** The member is no longer visible. */
  | { readonly type: "withdraw"; readonly path: string }
  /** Admission is closed. Tell these in-flight relays before the drain is written. */
  | {
      readonly type: "closeAdmission";
      readonly generation: string;
      readonly reason: DrainReason;
      readonly invocations: readonly string[];
    }
  /** Write the drain control line, then close the control channel. */
  | {
      readonly type: "drain";
      readonly generation: string;
      readonly reason: DrainReason;
      readonly finishMs: number;
    }
  | { readonly type: "kill"; readonly generation: string }
  /** Release what the exited generation held. */
  | { readonly type: "discard"; readonly generation: string }
  | { readonly type: "admitted"; readonly generation: string; readonly invocationId: string }
  | { readonly type: "refused"; readonly invocationId: string; readonly reason: DrainReason }
  /** Answer the lifecycle request in progress. */
  | { readonly type: "settle"; readonly operation: Operation; readonly outcome: Outcome }
  /** Something the lake did that the protocol does not expect; log it. */
  | { readonly type: "anomaly"; readonly generation: string; readonly message: string };

export interface Prepared {
  readonly name: string;
  readonly coreVersion: string;
  readonly wireVersion: number;
}

export interface MemberContext {
  /** Canonical workspace path: the member's identity. */
  readonly path: string;
  /** Captured at start; a recovery replacement starts with it. */
  readonly env: Env;
  readonly operation: Operation;
  /** `""` until the host reports a spawned generation, and again between generations. */
  readonly generation: string;
  readonly pid: number | undefined;
  readonly prepared: Prepared | undefined;
  /** The ready reply's info object, as received. */
  readonly info: Uint8Array | undefined;
  readonly drain: DrainReason | undefined;
  /** Start a replacement once the drained generation exits. */
  readonly replace: boolean;
  /** The failure to report once the current generation has exited. */
  readonly failure: string | undefined;
  /** The current generation's exit, when it came before the reply channel's verdict. */
  readonly exit: ExitStatus | undefined;
  /** The reply channel ended while ready; Go reads that verdict when a drain begins. */
  readonly replyEnded: { readonly error: string | undefined } | undefined;
  readonly invocations: Readonly<Record<string, Invocation>>;
  readonly recoveries: number;
  readonly lastExit: ExitStatus | undefined;
}

type Event<T extends MemberEvent["type"]> = Extract<MemberEvent, { type: T }>;
type Args = { readonly context: MemberContext; readonly event: MemberEvent };

// The `command` action does nothing when run: `step` collects its params as the commands.
// No actors, children, guards or delays: the empty slots are XState's way of saying none.
/* oxlint-disable typescript/no-generated-empty-object-type */
const machineSetup = setup<
  MemberContext,
  MemberEvent,
  Record<never, never>,
  Record<never, never>,
  { command: MemberCommand },
  Record<never, never>,
  never,
  "published" | "admitting",
  { readonly path: string }
>({ actions: { command: () => {} } });
/* oxlint-enable typescript/no-generated-empty-object-type */
const assign = machineSetup.assign;

const command = (make: (args: Args) => MemberCommand) => ({
  type: "command" as const,
  params: make,
});
// Commands.
const spawn = command(({ context }) => ({
  type: "spawn",
  env: context.env,
  operation: context.operation,
}));
const kill = command(({ context }) => ({ type: "kill", generation: context.generation }));
const discard = command(({ context }) => ({ type: "discard", generation: context.generation }));
const publish = command(({ context }) => ({ type: "publish", path: context.path }));
const withdraw = command(({ context }) => ({ type: "withdraw", path: context.path }));
const succeed = command(({ context }) => ({
  type: "settle",
  operation: context.operation,
  outcome: { ok: true },
}));
const fail = command(({ context }) => ({
  type: "settle",
  operation: context.operation,
  outcome: { ok: false, message: context.failure ?? "lake failed" },
}));
const armStartup = command(({ context }) => ({
  type: "arm",
  generation: context.generation,
  deadline: "startup",
  ms: startupBudgetMs,
}));
const activate = command(({ context }) => ({ type: "activate", generation: context.generation }));
const closeAdmission = command(({ context }) => ({
  type: "closeAdmission",
  generation: context.generation,
  reason: context.drain ?? "stop",
  invocations: Object.keys(context.invocations),
}));
const writeDrain = command(({ context }) => ({
  type: "drain",
  generation: context.generation,
  reason: context.drain ?? "stop",
  finishMs: drainFinishMs,
}));
const armStop = command(({ context }) => ({
  type: "arm",
  generation: context.generation,
  deadline: "stop",
  ms: stopBudgetMs,
}));
const admitted = command(({ context, event }) => ({
  type: "admitted",
  generation: context.generation,
  invocationId: as(event, "ADMIT").invocationId,
}));
const refused = command(({ context, event }) => ({
  type: "refused",
  invocationId: as(event, "ADMIT").invocationId,
  reason: context.drain ?? "stop",
}));
const unexpectedReply = command(({ context, event }) => ({
  type: "anomaly",
  generation: context.generation,
  message: `lake sent ${goQuote(as(event, "REPLY").reply.kind)} while ready`,
}));

// Context updates.
const fresh = (operation: Operation) =>
  assign(({ context }: Args) => ({
    operation,
    generation: "",
    pid: undefined,
    prepared: undefined,
    info: undefined,
    drain: undefined,
    replace: false,
    failure: undefined,
    exit: undefined,
    replyEnded: undefined,
    invocations: {},
    recoveries: context.recoveries,
  }));
const failWith = (message: (args: Args) => string) =>
  assign({ failure: (args: Args) => message(args) });
const recordExit = assign({
  lastExit: ({ event }: Args) => as(event, "EXIT").status,
  exit: ({ event }: Args) => as(event, "EXIT").status,
});
const stopOperation = assign({ operation: "stop" as const });

// Guards and messages.
const deadlineIs =
  (deadline: Deadline) =>
  ({ event }: Args) =>
    as(event, "DEADLINE").deadline === deadline;
const preparedRejected = (args: Args) => preparedFailure(args) !== undefined;
const readyRejected = (args: Args) => readyFailure(args) !== undefined;
const exitedBefore = (phase: string) =>
  failWith(({ event }) => `lake exited before ${phase}: ${describeExit(as(event, "EXIT").status)}`);
const replyEndedBefore = (phase: string) =>
  failWith(({ event }) => `lake exited before ${phase}: ${as(event, "REPLY_END").error ?? "EOF"}`);

// Shared transitions.
const startOn = {
  START: {
    target: "spawning",
    actions: [fresh("start"), assign({ env: ({ event }: Args) => as(event, "START").env }), spawn],
  },
} as const;
const spawnOutcome = {
  SPAWNED: {
    target: "awaitingPrepared",
    actions: [
      assign({
        generation: ({ event }: Args) => as(event, "SPAWNED").generation,
        pid: ({ event }: Args) => as(event, "SPAWNED").pid,
      }),
      armStartup,
    ],
  },
  SPAWN_FAILED: {
    target: "failed",
    actions: [failWith(({ event }) => as(event, "SPAWN_FAILED").message), fail],
  },
} as const;
/** A startup that cannot continue: kill, then report once the process has exited. */
const abort = (message: (args: Args) => string) => ({
  target: "abortingStart",
  actions: [failWith(message), kill],
});
/** A process that exited during startup is never published, whatever its replies say. */
const startupExit = (phase: string) => ({
  target: "failed",
  actions: [recordExit, exitedBefore(phase), discard, fail],
});
const readyReply = {
  REPLY: [
    { guard: readyRejected, ...abort((args) => readyFailure(args) ?? "") },
    {
      target: "ready",
      actions: [
        assign({ info: ({ event }: Args) => as(event, "REPLY").reply.info }),
        publish,
        succeed,
      ],
    },
  ],
  REPLY_END: { target: "abortingStart", actions: [replyEndedBefore("ready"), kill] },
  DEADLINE: { guard: deadlineIs("startup"), ...abort(() => "lake startup timed out before ready") },
  EXIT: startupExit("ready"),
} as const;
const invocationProgress = {
  STREAMING: {
    actions: assign({
      invocations: ({ context, event }: Args) => {
        const { invocationId } = as(event, "STREAMING");
        const invocation = context.invocations[invocationId];
        return invocation === undefined
          ? context.invocations
          : {
              ...context.invocations,
              [invocationId]: { ...invocation, phase: "streaming" as const },
            };
      },
    }),
  },
  SETTLED: {
    actions: assign({
      invocations: ({ context, event }: Args) => {
        const { [as(event, "SETTLED").invocationId]: _settled, ...rest } = context.invocations;
        return rest;
      },
    }),
  },
} as const;
/** Admission closes before the drain line is written. */
const drainCommands = [closeAdmission, writeDrain, armStop] as const;
/** After the drain line: the first reply-channel verdict, then the exit. */
const stopVerdict = {
  REPLY: [
    {
      guard: ({ event }: Args) => as(event, "REPLY").reply.kind === "failed",
      target: "awaitingStopExit",
      actions: failWith(({ event }) => lakeFailure(as(event, "REPLY").reply)),
    },
    {
      guard: ({ event }: Args) => as(event, "REPLY").reply.kind === "stopped",
      target: "awaitingStopExit",
    },
    {
      target: "forcingStop",
      actions: [
        failWith(({ event }) => `invalid lake stop message: ${as(event, "REPLY").reply.kind}`),
        kill,
      ],
    },
  ],
  REPLY_END: [
    {
      guard: ({ event }: Args) => as(event, "REPLY_END").error === undefined,
      target: "awaitingStopExit",
    },
    {
      target: "forcingStop",
      actions: [failWith(({ event }) => as(event, "REPLY_END").error ?? ""), kill],
    },
  ],
} as const;
const stopTimeout = {
  DEADLINE: {
    guard: deadlineIs("stop"),
    target: "forcingStop",
    actions: [failWith(() => "lake shutdown timed out"), kill],
  },
} as const;
const refuse = { ADMIT: { actions: refused } } as const;

const machine = machineSetup.createMachine({
  id: "member",
  context: ({ input }) => ({
    path: input.path,
    env: null,
    operation: "start",
    generation: "",
    pid: undefined,
    prepared: undefined,
    info: undefined,
    drain: undefined,
    replace: false,
    failure: undefined,
    exit: undefined,
    replyEnded: undefined,
    invocations: {},
    recoveries: 0,
    lastExit: undefined,
  }),
  initial: "stopped",
  states: {
    stopped: { on: startOn },
    failed: { on: startOn },
    spawning: { on: spawnOutcome },
    /** Spawning the one replacement an unintentional exit earns. */
    recovering: {
      on: {
        ...spawnOutcome,
        // A restart-host snapshot may have caught this member before it exited. The restart
        // owns the lifecycle lock, so recovery has not started; use the exit as the stop verdict.
        STOP: [
          {
            guard: (args: Args) => uncleanExit(recoveryExit(args)),
            target: "failed",
            actions: [stopOperation, failWith((args) => stopExitMessage(recoveryExit(args))), fail],
          },
          { target: "stopped", actions: [stopOperation, succeed] },
        ],
      },
    },
    awaitingPrepared: {
      on: {
        REPLY: [
          { guard: preparedRejected, ...abort((args) => preparedFailure(args) ?? "") },
          {
            target: "activating",
            actions: [
              assign({
                prepared: ({ event }: Args) => {
                  const { reply } = as(event, "REPLY");
                  return {
                    name: reply.name,
                    coreVersion: reply.coreVersion,
                    wireVersion: reply.wireVersion,
                  };
                },
              }),
              activate,
            ],
          },
        ],
        REPLY_END: { target: "abortingStart", actions: [replyEndedBefore("prepared"), kill] },
        DEADLINE: {
          guard: deadlineIs("startup"),
          ...abort(() => "lake startup timed out before prepared"),
        },
        EXIT: startupExit("prepared"),
      },
    },
    /** The activate line is being written; the ready reply may overtake the write's completion. */
    activating: {
      on: {
        ACTIVATED: "awaitingReady",
        ACTIVATE_FAILED: abort(({ event }) => as(event, "ACTIVATE_FAILED").message),
        ...readyReply,
      },
    },
    awaitingReady: { on: readyReply },
    /** Killed during startup; the failure is reported once the process has exited. */
    abortingStart: {
      on: { EXIT: { target: "failed", actions: [recordExit, discard, fail] } },
    },
    ready: {
      tags: ["published", "admitting"],
      on: {
        ADMIT: {
          actions: [
            assign({
              invocations: ({ context, event }: Args) => {
                const { invocationId, requestId } = as(event, "ADMIT");
                return {
                  ...context.invocations,
                  [invocationId]: { requestId, phase: "admitted" as const },
                };
              },
            }),
            admitted,
          ],
        },
        ...invocationProgress,
        STOP: {
          target: "draining",
          actions: [
            assign({
              operation: "stop" as const,
              drain: ({ event }: Args) => as(event, "STOP").reason,
              replace: false,
            }),
            ...drainCommands,
          ],
        },
        RESTART: {
          target: "draining",
          actions: [
            assign({
              operation: "restart" as const,
              env: ({ event }: Args) => as(event, "RESTART").env,
              drain: "restart" as const,
              replace: true,
            }),
            ...drainCommands,
          ],
        },
        EXIT: [
          {
            guard: ({ event }: Args) => as(event, "EXIT").recover,
            target: "recovering",
            actions: [
              recordExit,
              withdraw,
              discard,
              fresh("recovery"),
              assign({ recoveries: ({ context }: Args) => context.recoveries + 1 }),
              spawn,
            ],
          },
          { target: "stopped", actions: [recordExit, withdraw, discard, fresh("stop")] },
        ],
        REPLY: { actions: unexpectedReply },
        REPLY_END: {
          actions: assign({
            replyEnded: ({ event }: Args) => ({ error: as(event, "REPLY_END").error }),
          }),
        },
      },
    },
    draining: {
      tags: ["published"],
      // Go's stop reads a reply-channel verdict that arrived while ready before any new one.
      always: [
        {
          guard: ({ context }: Args) =>
            context.replyEnded !== undefined && context.replyEnded.error === undefined,
          target: "awaitingStopExit",
          actions: assign({ replyEnded: undefined }),
        },
        {
          guard: ({ context }: Args) => context.replyEnded !== undefined,
          target: "forcingStop",
          actions: [
            failWith(({ context }) => context.replyEnded?.error ?? ""),
            assign({ replyEnded: undefined }),
            kill,
          ],
        },
      ],
      on: {
        ...refuse,
        ...invocationProgress,
        ...stopVerdict,
        ...stopTimeout,
        EXIT: { actions: recordExit },
      },
    },
    /**
     * The runner answered the drain; its exit settles the stop. The host bounds this wait and
     * reaps a runner that hangs here, so the stop deadline no longer applies.
     */
    awaitingStopExit: {
      tags: ["published"],
      always: { guard: ({ context }: Args) => context.exit !== undefined, target: "settlingStop" },
      on: {
        ...refuse,
        ...invocationProgress,
        EXIT: { target: "settlingStop", actions: recordExit },
      },
    },
    /** Killed during a stop; the failure is reported once the process has exited. */
    forcingStop: {
      tags: ["published"],
      always: { guard: ({ context }: Args) => context.exit !== undefined, target: "settlingStop" },
      on: {
        ...refuse,
        ...invocationProgress,
        EXIT: { target: "settlingStop", actions: recordExit },
      },
    },
    settlingStop: {
      always: [
        {
          guard: (args: Args) => stopFailure(args.context) !== undefined,
          target: "failed",
          actions: [
            failWith(({ context }) => stopFailure(context) ?? ""),
            // Relays of a withdrawn generation settle unseen; keep none for inspection.
            assign({ invocations: {} }),
            withdraw,
            discard,
            fail,
          ],
        },
        {
          guard: ({ context }: Args) => context.replace,
          target: "spawning",
          actions: [withdraw, discard, fresh("restart"), spawn],
        },
        { target: "stopped", actions: [withdraw, discard, succeed] },
      ],
    },
  },
});

export type MemberSnapshot = SnapshotFrom<typeof machine>;
export type MemberState = MemberSnapshot["value"];

export interface Step {
  readonly snapshot: MemberSnapshot;
  readonly commands: readonly MemberCommand[];
  /** False when the event was stale or meaningless in the current state; nothing changed. */
  readonly accepted: boolean;
}

export function createMember(path: string): MemberSnapshot {
  return initialTransition(machine, { path })[0];
}

/**
 * Applies one event. Facts about another generation, and invocation events for unknown
 * invocations, are dropped before the machine sees them.
 */
export function step(snapshot: MemberSnapshot, event: MemberEvent): Step {
  if (isStale(snapshot.context, event)) return { snapshot, commands: [], accepted: false };
  const [next, actions] = transition(machine, snapshot, event);
  const commands = actions.flatMap((action): readonly MemberCommand[] => {
    if (action.type === "command") return [action.params];
    return [];
  });
  return { snapshot: next, commands, accepted: next !== snapshot || commands.length > 0 };
}

/** Visible to routing, listings and the name-collision check: ready, or draining until it exits. */
export function isPublished(snapshot: MemberSnapshot): boolean {
  return snapshot.hasTag("published");
}

export function isAdmitting(snapshot: MemberSnapshot): boolean {
  return snapshot.hasTag("admitting");
}

/** `%w` of a Go `exec.ExitError`. */
export function describeExit(status: ExitStatus): string {
  if (status.code !== null) return `exit status ${status.code}`;
  const signal = status.signal ?? "unknown";
  return `signal: ${signalDescriptions.get(signal) ?? signal}`;
}

// -- Private helpers --

function as<T extends MemberEvent["type"]>(event: MemberEvent, type: T): Event<T> {
  if (event.type !== type) throw new TypeError(`expected ${type}, got ${event.type}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the check above.
  return event as Event<T>;
}

function isStale(context: MemberContext, event: MemberEvent): boolean {
  // Requests, and spawn outcomes that introduce a generation, are never stale.
  if (!("generation" in event) || event.type === "SPAWNED") return false;
  if (event.generation === "" || event.generation !== context.generation) return true;
  return "invocationId" in event && event.type !== "ADMIT"
    ? !(event.invocationId in context.invocations)
    : false;
}

function lakeFailure(reply: LakeReply): string {
  return `lake ${reply.phase} failed: ${sprint(reply.error)}`;
}

/** Go's checks of the prepared reply, in Go's order. */
function preparedFailure({ context, event }: Args): string | undefined {
  const { reply, nameTaken } = as(event, "REPLY");
  if (reply.kind === "failed") return lakeFailure(reply);
  if (reply.v !== lakeWireVersion || reply.wireVersion !== lakeWireVersion)
    return (
      `incompatible lake wire protocol: supervisor lakeWireVersion=${lakeWireVersion}, ` +
      `lake lakeWireVersion=${reply.wireVersion} (frame v=${reply.v}); ` +
      "install compatible supervisor and @botlake/core versions"
    );
  if (reply.kind !== "prepared" || reply.generation !== context.generation)
    return "lake returned an incompatible prepared handshake";
  if (!isWorkspaceName(reply.name)) return `invalid workspace name ${goQuote(reply.name)}`;
  if (nameTaken) return `duplicate workspace name: ${reply.name}`;
  return undefined;
}

/** Go's checks of the ready reply, in Go's order. */
function readyFailure({ context, event }: Args): string | undefined {
  const { reply } = as(event, "REPLY");
  if (reply.kind === "failed") return lakeFailure(reply);
  if (reply.kind !== "ready" || reply.generation !== context.generation)
    return "lake returned an invalid ready handshake";
  const info = reply.info === undefined ? {} : readInfo(reply.info);
  if (
    info["name"] !== context.prepared?.name ||
    info["coreVersion"] !== context.prepared?.coreVersion ||
    info["path"] !== context.path
  )
    return "lake ready metadata does not match prepared handshake";
  return undefined;
}

function readInfo(info: Uint8Array): Readonly<Record<string, unknown>> {
  const value: unknown = JSON.parse(new TextDecoder().decode(info));
  return typeof value === "object" && value !== null ? { ...value } : {};
}

/** What a finished stop reports: the drain's failure, otherwise an unclean exit. */
function stopFailure(context: MemberContext): string | undefined {
  if (context.failure !== undefined) return context.failure;
  const exit = context.exit;
  return exit !== undefined && uncleanExit(exit) ? stopExitMessage(exit) : undefined;
}

function recoveryExit({ context }: Args): ExitStatus {
  if (context.lastExit === undefined) throw new Error("recovering lake has no recorded exit");
  return context.lastExit;
}

function uncleanExit(exit: ExitStatus): boolean {
  return exit.code !== 0 || exit.signal !== null;
}

function stopExitMessage(exit: ExitStatus): string {
  return `lake exited during stop: ${describeExit(exit)}`;
}

/** Go's `syscall.Signal` text for the signals a lake usually dies of, the same on every platform. */
const signalDescriptions: ReadonlyMap<string, string> = new Map([
  ["SIGHUP", "hangup"],
  ["SIGINT", "interrupt"],
  ["SIGQUIT", "quit"],
  ["SIGKILL", "killed"],
  ["SIGSEGV", "segmentation fault"],
  ["SIGPIPE", "broken pipe"],
  ["SIGTERM", "terminated"],
]);

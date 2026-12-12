import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Fault, requireValue } from "../core/json.ts";
import type { Graph } from "../core/store.ts";
import type { Scheduler } from "../wakes/scheduler.ts";
import { createActivationHost } from "./activation-host.ts";
import type { Clock } from "./clock.ts";
import { parseArgs, type Command } from "./command-line.ts";
import type { Context, Invocation, Peers, Processes, Extension } from "./context.ts";
import { runLakeEffect } from "./effect-bridge.ts";
import { observerDelivery } from "./event-delivery.ts";
import { Bins } from "./executables.ts";
import {
  captureLegacyObserverEnv,
  promiseInvocations,
  type PromiseInvocations,
  stoppedRuntime,
  unavailablePeer,
  unavailableProcess,
} from "./invocation-interop.ts";
import { createInvocations, invocationDrained, type InvocationAnswer } from "./invocations.ts";
import { operationPrimer, validatePriming } from "./operation-primers.ts";
import { prepareNative, type RegisteredOperation } from "./operations.ts";
import { selectPeerCustody } from "./peer-custody-construction.ts";
import { createServiceProjection } from "./service-projection.ts";
import {
  createRegistrations,
  constructStore,
  registerStoreEvents,
  metaOps,
} from "./store-events-construction.ts";
import { constructScheduler, selectClock } from "./wake-construction.ts";
import { bindingOrigins } from "./workspace-config.ts";

const nonBlank = Schema.decodeUnknownSync(Schema.NonEmptyString);
const parseArgv = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const unavailable: Processes = {
  launch: unavailableProcess,
  get: unavailableProcess,
  listOwned: unavailableProcess,
  cancel: unavailableProcess,
  acknowledge: unavailableProcess,
};

export { isStream } from "./effect-bridge.ts";

/** Internal wire admission; the public Runtime facade projects the R1 Promise answer. */
export const executeInvocation = Symbol("executeInvocation");
export const startRuntime = Symbol("startRuntime");
export const stopRuntime = Symbol("stopRuntime");

interface InvocationOptions {
  identity?: string;
  argv?: boolean;
  timeoutMs?: number;
  requestId?: string;
  signal?: AbortSignal;
  payloads?: Record<string, string>;
  cwd?: string;
  worktreeRoot?: string;
  gitCommonDir?: string;
  env?: Record<string, string | undefined>;
  terminal?: Invocation["terminal"];
  outputFormat?: Invocation["output"]["format"];
  onText?: () => void;
}

export class Runtime {
  readonly graph: Graph;
  readonly scheduler: Scheduler;
  readonly context: Context;
  readonly errors: unknown[] = [];
  private readonly invocationEnv: PromiseInvocations;
  private readonly registrations: ReturnType<typeof createRegistrations>;
  private readonly activation: ReturnType<typeof createActivationHost>;
  private startRequested = false;
  private shutdown: Promise<void> | undefined;
  private readonly invocations: ReturnType<typeof createInvocations>;
  private readonly storeDelivery: ReturnType<typeof observerDelivery>;
  private phase: "registering" | "starting" | "ready" | "stopping" | "stopped" = "registering";

  constructor(options: {
    database: string;
    workspace?: string;
    env?: Record<string, string | undefined>;
    clock?: Clock;
    processes?: Processes;
    peers?: Peers;
    /** Reports an unexpected driver failure to the owner of an activated runtime. */
    onFatal?: (error: Error) => void;
  }) {
    const bins = new Bins();
    const clock = selectClock(options.clock);
    const env = { lake: { ...(options.env ?? process.env) }, bl: {} };
    const invocationEnv = promiseInvocations(env);
    this.invocationEnv = invocationEnv;

    const report = (error: unknown) => {
      this.errors.push(error);
    };
    this.storeDelivery = observerDelivery(report);
    this.graph = constructStore(
      options.database,
      clock,
      (event) => {
        this.registrations.publish(event);
      },
      report,
    );
    const projections = createServiceProjection(invocationEnv, () => this.graph.inTransaction);
    let schedulerDefect: Error | undefined;
    let activated = false;
    this.scheduler = constructScheduler(this.graph, clock, report, (error) => {
      this.errors.push(error);
      if (schedulerDefect !== undefined) return;
      schedulerDefect = error;
      if (!activated) return;
      this.stopAfterDefect();
      options.onFatal?.(error);
    });
    this.registrations = createRegistrations({
      bins,
      graph: this.graph,
      clock,
      report,
      enqueue: (action) => {
        this.storeDelivery.enqueue(
          captureLegacyObserverEnv(invocationEnv, action, (captured, work) =>
            projections.scoped(
              {
                label: "legacy after-commit observer",
                reason: () => (this.phase === "stopping" ? invocationDrained : undefined),
                report,
              },
              work,
              captured,
            ),
          ),
        );
      },
      collecting: () => {
        this.collecting();
      },
      validate: {
        opName: (name) => {
          nonBlank(name.trim());
        },
      },
    });

    const context = {
      workspace: options.workspace ?? process.cwd(),
      get env() {
        return invocationEnv.getStore() ?? env;
      },
      graph: this.graph,
      scheduler: this.scheduler,
      clock,
      ...selectPeerCustody(options, {
        processes: unavailable,
        peers: () => ({
          resolve: unavailablePeer,
          call: unavailablePeer,
          watch() {
            throw new Fault("peer", "Peer routing is unavailable");
          },
        }),
      }),
      ...this.registrations.callbacks,
    } satisfies Context;
    this.context = context;

    this.invocations = createInvocations(clock, context, report, projections);
    this.activation = createActivationHost({
      context,
      projections,
      report,
      resources: this.registrations.resources,
      extensionStore: (name, scope) => this.registrations.extensionStore(name, scope),
      collecting: () => {
        this.collecting();
      },
      beginStart: () => {
        this.beginStart();
      },
      ready: () => {
        if (schedulerDefect !== undefined) throw schedulerDefect;
        activated = true;
        this.phase = "ready";
      },
      registerNative: this.registrations.register,
      startScheduler: (scope) => {
        this.scheduler.start(scope);
      },
      scheduler: {
        name: "wake scheduler",
        revoke: () => {
          this.scheduler.revoke();
        },
        join: Effect.tryPromise((_signal) => this.scheduler.stop()),
        abandon: () => this.scheduler.abandon(),
      },
      stopping: () => {
        this.phase = "stopping";
        this.registrations.revokeStoreObservers();
      },
      invocations: { name: "invocations", ...this.invocations },
      drainEvents: this.storeDelivery.drain,
      closeEvents: this.storeDelivery.close,
      closeStore: () => {
        this.registrations.events.close();
        try {
          this.graph.close();
        } finally {
          this.phase = "stopped";
        }
      },
    });

    this.registrations.bins.registerOperation(this.registrations.register);
    registerStoreEvents(this.context, this.registrations.events);
    void runLakeEffect(this.storeDelivery.start);
  }

  start(extensions: Extension[]): Promise<void> {
    return runLakeEffect(this[startRuntime](extensions));
  }

  [startRuntime](extensions: Extension[]) {
    return Effect.suspend(() => {
      this.collecting();
      if (this.startRequested) throw new Fault("lifecycle", "Runtime startup already requested");
      this.startRequested = true;
      return this.invocations.start.pipe(
        Effect.andThen(this.activation.start([...extensions], bindingOrigins(extensions))),
      );
    });
  }

  discovery(
    name?: string,
    tier = "help",
    path: string[] = [],
    options: {
      identity?: string;
      env?: Record<string, string | undefined>;
      requestId?: string;
      signal?: AbortSignal;
      cwd?: string;
      worktreeRoot?: string;
      gitCommonDir?: string;
      terminal?: Invocation["terminal"];
      outputFormat?: Invocation["output"]["format"];
    } = {},
  ): unknown {
    const env = { lake: this.context.env.lake, bl: { ...options.env } };
    const invocation = this.invocationFacts(options, null);
    return this.invocationEnv.run(env, () =>
      this.discover(name, tier, path, invocation, options.signal),
    );
  }

  private discover(
    name: string | undefined,
    tier: string,
    path: string[],
    invocation: Omit<Invocation, "signal">,
    signal?: AbortSignal,
  ): unknown {
    signal?.throwIfAborted();
    if (tier !== "help" && name === undefined)
      throw new Fault("discovery", `${tier} requires an operation: bl ${tier} OP`);
    if (tier === "schema" && path.length > 0)
      throw new Fault("discovery", "Schemas describe an entire operation: bl schema OP");
    const cliOps = [...this.registrations.ops.values()].filter(
      (op): op is RegisteredOperation & { cli: Command } => op.cli !== undefined,
    );
    const ops =
      name === undefined
        ? cliOps
        : [
            requireValue(
              cliOps.find((op) => op.name === name),
              `Unknown op: ${name}`,
            ),
          ];

    return ops.map((op) => {
      let command = op.cli;
      for (const part of path)
        command = requireValue(command.commands?.[part], `Unknown subcommand: ${part}`);

      const scope = { name: op.name, path };
      switch (tier) {
        case "help":
          return {
            ...scope,
            cli:
              name === undefined ? { description: command.description } : discloseCommand(command),
            stream:
              path[0] !== undefined && prepareNative in op
                ? (op.streamCommands?.has(path[0]) ?? op.stream)
                : op.stream,
            deadline: op.deadline,
          };
        case "schema":
          return { ...scope, jsonSchema: op.jsonSchema?.() ?? null };
        case "about":
          return {
            ...scope,
            about:
              path.length === 0
                ? (op.about ?? null)
                : `No conceptual guidance is declared for ${[op.name, ...path].join(" ")}.`,
          };
        case "prime":
          return {
            ...scope,
            primer:
              path.length === 0
                ? operationPrimer(
                    this.registrations.primerAdditions(),
                    op,
                    this.context,
                    invocation,
                    signal,
                  )
                : `No runbook is declared for ${[op.name, ...path].join(" ")}.`,
          };
        default:
          throw new Fault("discovery", `Unknown discovery tier: ${tier}`);
      }
    });
  }
  invoke(name: string, input: unknown, options: InvocationOptions = {}): Promise<unknown> {
    return runLakeEffect(this[executeInvocation](name, input, options)).then((answer) =>
      answer.kind === "unary" ? answer.value : answer.asIterable(),
    );
  }

  [executeInvocation](
    name: string,
    input: unknown,
    options: InvocationOptions,
    hosted = false,
  ): Effect.Effect<InvocationAnswer, unknown> {
    return Effect.suspend((): Effect.Effect<InvocationAnswer, unknown> => {
      const began = this.context.clock.now();
      if (this.phase !== "ready") throw new Fault("lifecycle", "Runtime is not ready");
      const payloadSlots = Object.keys(options.payloads ?? {});
      if (payloadSlots.length > 0 && (metaOps.has(name) || options.argv !== true))
        throw new Fault("payload", `Unused payload: ${payloadSlots.join(", ")}`);

      if (metaOps.has(name)) {
        const path = Array.isArray(input)
          ? [...parseArgv(input)]
          : typeof input === "string"
            ? [input]
            : [];
        return Effect.succeed({
          kind: "unary",
          value: this.discovery(path[0], name, path.slice(1), options),
        });
      }

      const args = options.argv === true ? stringArgv(input) : undefined;
      if (args?.at(-1) === "--help" || args?.at(-1) === "-h") {
        const path = args.slice(0, -1);
        if (path.some((part) => part.startsWith("-")) || payloadSlots.length > 0)
          throw new Fault(
            "argv",
            "Use help OP [SUBCOMMAND...] without operation flags or payloads",
          );
        return Effect.succeed({
          kind: "unary",
          value: this.discovery(name, "help", path, options),
        });
      }

      const op = requireValue(this.registrations.ops.get(name), `Unknown op: ${name}`);
      const timeout = options.timeoutMs ?? (op.deadline === "unbounded" ? null : 30_000);
      if (timeout !== null && (!Number.isFinite(timeout) || timeout <= 0))
        throw new Fault("deadline", "Deadline must be positive");
      const deadline = timeout === null ? null : began + timeout;
      const payload: Effect.Effect<unknown, unknown> =
        args === undefined
          ? Effect.succeed(input)
          : Effect.suspend(() =>
              parseArgs(
                requireValue(op.cli, `Operation ${name} accepts JSON input only`),
                args,
                options.payloads,
              ),
            );
      const facts = {
        name,
        hosted,
        invocation: this.invocationFacts(options, deadline),
        env: { lake: this.context.env.lake, bl: { ...options.env } },
        signal: options.signal,
        onText: options.onText,
      };
      return this.invocations.invoke(
        prepareNative in op
          ? {
              ...facts,
              kind: "native",
              plan: payload.pipe(Effect.flatMap((value) => op[prepareNative](value))),
            }
          : { ...facts, kind: "legacy", op, payload },
      );
    });
  }

  drain(): Promise<void> {
    return this.scheduler.drain().then(() => runLakeEffect(this.storeDelivery.drain));
  }

  stop(): Promise<void> {
    if (this.phase === "stopped") return stoppedRuntime();
    if (this.shutdown !== undefined) return this.shutdown;
    // Install the shared Promise before shutdown calls synchronous revokers that may reenter.
    const done = Deferred.makeUnsafe<void, AggregateError>();
    this.shutdown = runLakeEffect(Deferred.await(done));
    void runLakeEffect(Deferred.into(this[stopRuntime](), done));
    return this.shutdown;
  }

  [stopRuntime](finishAdmitted?: Effect.Effect<void>) {
    return Effect.suspend(() =>
      this.phase === "stopped" ? Effect.void : this.activation.stop(undefined, finishAdmitted),
    );
  }

  // -- Private helpers --

  private stopAfterDefect(): void {
    void this.stop().catch((error: unknown) => {
      this.errors.push(error);
    });
  }

  private invocationFacts(
    options: {
      identity?: string;
      env?: Record<string, string | undefined>;
      requestId?: string;
      signal?: AbortSignal;
      cwd?: string;
      worktreeRoot?: string;
      gitCommonDir?: string;
      terminal?: Invocation["terminal"];
      outputFormat?: Invocation["output"]["format"];
    },
    deadline: number | null,
  ): Omit<Invocation, "signal"> {
    const actor = options.env?.["BL_ACTOR"]?.trim();
    const explicit = options.identity?.trim();
    if (explicit === "") throw new TypeError("Identity must not be blank");
    const identity = explicit ?? (actor === undefined || actor.length === 0 ? null : actor);

    return {
      identity,
      deadline,
      requestId: options.requestId ?? crypto.randomUUID(),
      cwd: options.cwd ?? this.context.workspace,
      worktreeRoot: options.worktreeRoot,
      gitCommonDir: options.gitCommonDir,
      terminal: options.terminal ?? { isTTY: false, columns: null },
      output: {
        format: options.outputFormat ?? "auto",
        text(value) {
          return value;
        },
      },
    };
  }

  private beginStart(): void {
    for (const op of this.registrations.ops.values())
      for (const dependency of op.dependencies)
        if (!this.registrations.ops.has(dependency) && !metaOps.has(dependency))
          throw new Fault("dependency", `${op.name} requires ${dependency}`);
    validatePriming(this.registrations.primerAdditions(), this.registrations.ops);
    this.scheduler.validate();
    this.phase = "starting";
  }

  private collecting(): void {
    if (this.phase !== "registering") throw new Fault("lifecycle", "Registrations are closed");
  }
}

// -- Private helpers --

function discloseCommand(command: Command): Command {
  if (command.commands === undefined) return command;

  return {
    description: command.description,
    ...(command.examples === undefined ? {} : { examples: command.examples }),
    ...(command.selector === undefined ? {} : { selector: command.selector }),
    ...(command.value === undefined ? {} : { value: command.value }),
    commands: Object.fromEntries(
      Object.entries(command.commands).map(([name, child]) => [
        name,
        {
          description: child.description,
          ...(child.value === undefined ? {} : { value: child.value }),
        },
      ]),
    ),
  };
}

function stringArgv(input: unknown): string[] {
  try {
    return [...parseArgv(input)];
  } catch {
    throw new Fault("argv", "Expected string argv");
  }
}

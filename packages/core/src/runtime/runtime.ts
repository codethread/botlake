import { AsyncLocalStorage } from "node:async_hooks";

import { z } from "zod";

import { Fault, requireValue } from "../core/json.ts";
import type { Graph } from "../core/store.ts";
import type { Scheduler } from "../wakes/scheduler.ts";
import { createActivationHost } from "./activation-host.ts";
import type { Clock } from "./clock.ts";
import { parseArgs, type Command } from "./command-line.ts";
import type { Context, Invocation, Op, Peers, Processes, Extension } from "./context.ts";
import {
  isStream,
  runLakeEffect,
  runLakeObserver,
  runSignalledLakeEffect,
} from "./effect-bridge.ts";
import { Bins } from "./executables.ts";
import { operationPrimer, validatePriming } from "./operation-primers.ts";
import { selectPeerCustody } from "./peer-custody-construction.ts";
import {
  createRegistrations,
  constructStore,
  registerStoreEvents,
  metaOps,
} from "./store-events-construction.ts";
import { constructScheduler, selectClock } from "./wake-construction.ts";

const operationNameSchema = z.compile(z.string().trim().min(1));
const identitySchema = z.compile(z.string().trim().min(1, "Identity must not be blank"));
const argvSchema = z.compile(z.array(z.string()));

const unavailable: Processes = {
  launch: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  get: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  listOwned: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  cancel: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  acknowledge: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
};

export { isStream } from "./effect-bridge.ts";

interface UnaryWork {
  readonly name: string;
  readonly requestId: string;
  readonly settled: Promise<void>;
}

export class Runtime {
  readonly graph: Graph;
  readonly scheduler: Scheduler;
  readonly context: Context;
  readonly errors: unknown[] = [];
  private readonly invocationEnv = new AsyncLocalStorage<Context["env"]>();
  private readonly registrations: ReturnType<typeof createRegistrations>;
  private readonly activation: ReturnType<typeof createActivationHost>;
  private startRequested = false;
  private readonly stopInvocations = new AbortController();
  private readonly unaryWork = new Set<UnaryWork>();
  private readonly stopEvents = new AbortController();
  private shutdown: Promise<void> | undefined;
  private eventQueue: Promise<void> | undefined;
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
    const invocationEnv = this.invocationEnv;

    const report = (error: unknown) => {
      this.errors.push(error);
    };
    this.graph = constructStore(
      options.database,
      clock,
      (event) => {
        this.registrations.publish(event);
      },
      report,
    );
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
        const signal = this.stopEvents.signal;
        if (signal.aborted) return;
        const pending = (this.eventQueue ?? Promise.resolve()).then(() => {
          if (signal.aborted) return;
          return runLakeObserver(action, signal, (cause) => {
            report(new Error("Store event delivery failed", { cause }));
          });
        });
        this.eventQueue = pending;
        void pending.then(() => {
          if (this.eventQueue === pending) this.eventQueue = undefined;
        });
      },
      collecting: () => {
        this.collecting();
      },
      validate: {
        opName: (name) => {
          operationNameSchema.parse(name);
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
          resolve: () => Promise.reject(new Fault("peer", "Peer routing is unavailable")),
          call: () => Promise.reject(new Fault("peer", "Peer routing is unavailable")),
          watch() {
            throw new Fault("peer", "Peer routing is unavailable");
          },
        }),
      }),
      ...this.registrations.callbacks,
    } satisfies Context;
    this.context = context;
    this.activation = createActivationHost({
      context,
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
      startScheduler: (scope) => {
        this.scheduler.start(scope);
      },
      scheduler: {
        name: "wake scheduler",
        revoke: () => {
          this.scheduler.revoke();
        },
        join: () => this.scheduler.stop(),
        abandon: () => this.scheduler.abandon(),
      },
      stopping: () => {
        this.phase = "stopping";
        this.registrations.revokeStoreObservers();
      },
      invocations: {
        name: "unary invocations",
        revoke: () => {
          this.stopInvocations.abort(
            new Fault("drained", "Lake invocation was interrupted by drain"),
          );
        },
        join: () => {
          if (this.unaryWork.size === 0) return;
          return Promise.all([...this.unaryWork].map(({ settled }) => settled)).then(() => {});
        },
        abandon: () => {
          const pending = [...this.unaryWork];
          this.unaryWork.clear();
          return pending.map(
            ({ name, requestId }) =>
              new Error(`Shutdown abandoned unary invocation ${name} (${requestId})`),
          );
        },
      },
      drainEvents: () => this.drainEvents(),
      closeStore: () => {
        this.stopEvents.abort();
        this.registrations.events.close();
        try {
          this.graph.close();
        } finally {
          this.phase = "stopped";
        }
      },
    });

    this.registrations.bins.registerOperation((op) => {
      this.context.register(op);
    });
    registerStoreEvents(this.context, this.registrations.events);
  }

  async start(extensions: Extension[]): Promise<void> {
    this.collecting();
    if (this.startRequested) throw new Fault("lifecycle", "Runtime startup already requested");
    this.startRequested = true;
    await runLakeEffect(this.activation.start([...extensions]));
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
    const invocation = this.createInvocation(options, null);
    return this.invocationEnv.run(env, () => this.discover(name, tier, path, invocation));
  }

  private discover(
    name: string | undefined,
    tier: string,
    path: string[],
    invocation: Invocation,
  ): unknown {
    invocation.signal.throwIfAborted();
    if (tier !== "help" && name === undefined)
      throw new Fault("discovery", `${tier} requires an operation: bl ${tier} OP`);
    if (tier === "schema" && path.length > 0)
      throw new Fault("discovery", "Schemas describe an entire operation: bl schema OP");
    const cliOps = [...this.registrations.ops.values()].filter(
      (op): op is Op & { cli: Command } => op.cli !== undefined,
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
            stream: op.stream,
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
                  )
                : `No runbook is declared for ${[op.name, ...path].join(" ")}.`,
          };
        default:
          throw new Fault("discovery", `Unknown discovery tier: ${tier}`);
      }
    });
  }
  async invoke(
    name: string,
    input: unknown,
    options: {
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
    } = {},
  ): Promise<unknown> {
    const began = this.context.clock.now();

    if (this.phase !== "ready") throw new Fault("lifecycle", "Runtime is not ready");
    const payloadSlots = Object.keys(options.payloads ?? {});
    if (payloadSlots.length > 0 && (metaOps.has(name) || options.argv !== true))
      throw new Fault("payload", `Unused payload: ${payloadSlots.join(", ")}`);

    if (metaOps.has(name)) {
      const path = Array.isArray(input)
        ? argvSchema.parse(input)
        : typeof input === "string"
          ? [input]
          : [];
      return this.discovery(path[0], name, path.slice(1), options);
    }

    if (options.argv === true) {
      const args = zStringArray(input);
      if (args.at(-1) === "--help" || args.at(-1) === "-h") {
        const path = args.slice(0, -1);
        if (path.some((part) => part.startsWith("-")) || payloadSlots.length > 0)
          throw new Fault(
            "argv",
            "Use help OP [SUBCOMMAND...] without operation flags or payloads",
          );
        return this.discovery(name, "help", path, options);
      }
    }

    const op = requireValue(this.registrations.ops.get(name), `Unknown op: ${name}`);
    const env = { lake: this.context.env.lake, bl: { ...options.env } };
    const timeout = options.timeoutMs ?? (op.deadline === "unbounded" ? null : 30000);
    if (timeout !== null && (!Number.isFinite(timeout) || timeout <= 0))
      throw new Fault("deadline", "Deadline must be positive");

    const controller = new AbortController();
    const callerSignal =
      options.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, options.signal]);
    // Legacy streams still finish or disconnect through their existing iterator path.
    const signal = op.stream
      ? callerSignal
      : AbortSignal.any([callerSignal, this.stopInvocations.signal]);
    const deadline = timeout === null ? null : began + timeout;

    let rejectAbort: (() => void) | undefined;
    const expired = new Promise<never>((_, reject) => {
      rejectAbort = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Fault("cancelled", "Invocation aborted", String(signal.reason)),
        );
      };
      signal.addEventListener("abort", rejectAbort, { once: true });
      if (signal.aborted) rejectAbort();
    });

    const cancelTimer =
      deadline === null
        ? undefined
        : this.context.clock.arm(deadline, () => {
            controller.abort(new Fault("deadline", `Op deadline exceeded: ${name}`));
          });
    if (deadline !== null && this.context.clock.now() >= deadline)
      controller.abort(new Fault("deadline", `Op deadline exceeded: ${name}`));

    const clock = this.context.clock;
    function withinDeadline(): void {
      if (deadline !== null && clock.now() >= deadline)
        throw new Fault("deadline", `Op deadline exceeded: ${name}`);
    }
    const cancel = (): void => {
      cancelTimer?.();
      if (rejectAbort !== undefined) signal.removeEventListener("abort", rejectAbort);
    };

    try {
      const result = await Promise.race([
        (async () => {
          const payload =
            options.argv === true
              ? await runSignalledLakeEffect(
                  parseArgs(
                    requireValue(op.cli, `Operation ${name} accepts JSON input only`),
                    zStringArray(input),
                    options.payloads,
                  ),
                  signal,
                )
              : input;
          signal.throwIfAborted();
          const call: Invocation = {
            ...this.createInvocation(options, deadline, signal),
            output: {
              format: options.outputFormat ?? "auto",
              text(value) {
                if (!op.stream) signal.throwIfAborted();
                options.onText?.();
                return value;
              },
            },
          };
          const invoke = () => op.invoke(payload, this.context, call);
          return this.invocationEnv.run(env, () =>
            op.stream ? invoke() : this.runUnary(name, call.requestId, invoke),
          );
        })(),
        expired,
      ]);
      if (!op.stream) signal.throwIfAborted();
      withinDeadline();

      if (isStream(result)) {
        const invocationEnv = this.invocationEnv;
        const iterator = invocationEnv.run(env, () => result[Symbol.asyncIterator]());
        const errors = this.errors;
        async function* timed(): AsyncGenerator {
          try {
            while (true) {
              const next = await Promise.race([
                invocationEnv.run(env, () => iterator.next()),
                expired,
              ]);
              withinDeadline();
              if (next.done === true) break;
              yield next.value;
            }
          } finally {
            cancel();
            controller.abort(new Fault("cancelled", "Stream closed"));
            try {
              await invocationEnv.run(env, () => iterator.return?.());
            } catch (error) {
              errors.push(error);
            }
          }
        }
        return timed();
      }

      cancel();
      return result;
    } catch (error) {
      cancel();
      throw error;
    }
  }

  async drain(): Promise<void> {
    await this.scheduler.drain();
    await this.drainEvents();
  }

  private drainEvents(): void | Promise<void> {
    return this.eventQueue?.then(() => this.drainEvents());
  }

  stop(): Promise<void> {
    if (this.phase === "stopped") return Promise.resolve();
    if (this.shutdown !== undefined) return this.shutdown;
    const done = Promise.withResolvers<void>();
    this.shutdown = done.promise;
    void runLakeEffect(this.activation.stop()).then(done.resolve, done.reject);
    return this.shutdown;
  }

  // -- Private helpers --

  private async runUnary(name: string, requestId: string, invoke: () => Promise<unknown>) {
    // Admission precedes calling user code, which may synchronously reenter Runtime.stop().
    // Caller cancellation races only the reply; this record belongs to actual settlement.
    const done = Promise.withResolvers<void>();
    const work = { name, requestId, settled: done.promise };
    this.unaryWork.add(work);
    try {
      return await invoke();
    } finally {
      this.unaryWork.delete(work);
      done.resolve();
    }
  }

  private stopAfterDefect(): void {
    void this.stop().catch((error: unknown) => {
      this.errors.push(error);
    });
  }

  private createInvocation(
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
    signal = options.signal ?? new AbortController().signal,
  ): Invocation {
    const actor = options.env?.["BL_ACTOR"]?.trim();
    const identity =
      options.identity === undefined
        ? actor === undefined || actor.length === 0
          ? null
          : actor
        : identitySchema.parse(options.identity);

    return {
      identity,
      signal,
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

function zStringArray(input: unknown): string[] {
  const parsed = argvSchema.safeParse(input);
  if (!parsed.success) throw new Fault("argv", "Expected string argv");
  return parsed.data;
}

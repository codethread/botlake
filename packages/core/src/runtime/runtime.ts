import { AsyncLocalStorage } from "node:async_hooks";

import { DepGraph, DepGraphCycleError } from "dependency-graph";
import { z } from "zod";

import { Fault, requireValue } from "../core/json.ts";
import { namedQuerySchema } from "../core/query.ts";
import type { Graph, GraphEvent } from "../core/store.ts";
import { Bins } from "./bins.ts";
import { parseArgs, type Command } from "./cli.ts";
import type { Clock } from "./clock.ts";
import type { Context, Invocation, Op, Peers, Processes, Resource, Extension } from "./context.ts";
import { selectPeerCustody } from "./peer-custody-construction.ts";
import { operationPrimer, validatePriming } from "./priming.ts";
import type { Scheduler } from "./scheduler.ts";
import {
  createRegistrations,
  constructStore,
  registerStoreEvents,
  metaOps,
} from "./store-events-construction.ts";
import { constructScheduler, selectClock } from "./wake-construction.ts";

const operationNameSchema = z.compile(z.string().trim().min(1));
const identitySchema = z.compile(z.string().trim().min(1, "Identity must not be blank"));
const queryNameSchema = z.compile(z.string().min(1));
const argvSchema = z.compile(z.array(z.string()));

const unavailable: Processes = {
  launch: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  get: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  listOwned: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  cancel: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
  acknowledge: () => Promise.reject(new Fault("process", "Botlake custody is unavailable")),
};

export function isStream(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

export class Runtime {
  readonly graph: Graph;
  readonly scheduler: Scheduler;
  readonly context: Context;
  readonly errors: unknown[] = [];
  private readonly invocationEnv = new AsyncLocalStorage<Context["env"]>();
  private readonly registrations: ReturnType<typeof createRegistrations>;
  private readonly started: Resource[] = [];
  private eventQueue = Promise.resolve();
  private phase: "registering" | "starting" | "ready" | "stopping" | "stopped" = "registering";

  constructor(options: {
    database: string;
    workspace?: string;
    env?: Record<string, string | undefined>;
    clock?: Clock;
    processes?: Processes;
    peers?: Peers;
  }) {
    const bins = new Bins();
    const clock = selectClock(options.clock);
    const env = { lake: { ...(options.env ?? process.env) }, bl: {} };
    const invocationEnv = this.invocationEnv;

    this.graph = constructStore(options.database, clock, (event) => {
      this.publish(event);
    });
    this.scheduler = constructScheduler(this.graph, clock, (error) => {
      this.errors.push(error);
    });
    this.registrations = createRegistrations({
      bins,
      graph: this.graph,
      clock,
      report: (error) => {
        this.errors.push(error);
      },
      enqueue: (action) => {
        this.eventQueue = this.eventQueue.then(action);
      },
      collecting: () => {
        this.collecting();
      },
      validate: {
        opName: (name) => {
          operationNameSchema.parse(name);
        },
        queryName: (name) => {
          queryNameSchema.parse(name);
        },
        query: (query) => namedQuerySchema.parse(query),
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

    this.context.register(this.registrations.bins.operation());
    registerStoreEvents(this.context, this.registrations.events);
  }

  async start(extensions: Extension[]): Promise<void> {
    this.collecting();
    try {
      const selected = new DepGraph<Extension>();
      for (const extension of extensions) {
        if (selected.hasNode(extension.name))
          throw new Fault("collision", `Duplicate extension: ${extension.name}`);
        selected.addNode(extension.name, extension);
      }
      for (const extension of extensions)
        for (const dependency of extension.requires ?? []) {
          if (!selected.hasNode(dependency))
            throw new Fault(
              "dependency",
              `${extension.name} requires explicitly selected ${dependency}`,
            );
          selected.addDependency(extension.name, dependency);
        }

      let ordered: string[];
      try {
        ordered = selected.overallOrder();
      } catch (error) {
        if (error instanceof DepGraphCycleError)
          throw new Fault(
            "dependency",
            `Extension dependency cycle: ${error.cyclePath.join(" -> ")}`,
          );
        throw error;
      }

      for (const name of ordered) await selected.getNodeData(name).activate(this.context);
      for (const op of this.registrations.ops.values())
        for (const dependency of op.dependencies)
          if (!this.registrations.ops.has(dependency) && !metaOps.has(dependency))
            throw new Fault("dependency", `${op.name} requires ${dependency}`);
      validatePriming(this.registrations.primerAdditions(), this.registrations.ops);
      this.scheduler.validate();

      this.phase = "starting";
      for (const resource of this.registrations.resources) {
        this.started.push(resource);
        await resource.start();
      }
      this.scheduler.start();
      this.phase = "ready";
    } catch (error) {
      try {
        await this.stop();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Runtime startup and cleanup failed", {
          cause: cleanup,
        });
      }
      throw error;
    }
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
    const signal =
      options.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, options.signal]);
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
              ? await parseArgs(
                  requireValue(op.cli, `Operation ${name} accepts JSON input only`),
                  zStringArray(input),
                  options.payloads,
                )
              : input;
          signal.throwIfAborted();
          return this.invocationEnv.run(env, () =>
            op.invoke(payload, this.context, {
              ...this.createInvocation(options, deadline, signal),
              output: {
                format: options.outputFormat ?? "auto",
                text(value) {
                  options.onText?.();
                  return value;
                },
              },
            }),
          );
        })(),
        expired,
      ]);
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
    for (;;) {
      const pending = this.eventQueue;
      await pending;
      if (pending === this.eventQueue) return;
    }
  }

  async stop(): Promise<void> {
    if (this.phase === "stopped") return;
    this.phase = "stopping";
    // Stop admission first, then let resources revoke work that scheduler drain awaits.
    const schedulerStopped = this.scheduler.stop();
    const errors: unknown[] = [];
    for (const resource of this.started.toReversed()) {
      try {
        resource.quiesce?.();
      } catch (error) {
        errors.push(error);
      }
    }
    await schedulerStopped;

    for (const resource of this.started.toReversed()) {
      try {
        await resource.stop();
      } catch (error) {
        errors.push(error);
      }
    }

    await this.drain();
    this.registrations.events.close();
    this.graph.close();
    this.phase = "stopped";
    if (errors.length > 0) throw new AggregateError(errors, "Resource shutdown failed");
  }

  // -- Private helpers --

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

  private collecting(): void {
    if (this.phase !== "registering") throw new Fault("lifecycle", "Registrations are closed");
  }

  private publish(event: GraphEvent): void {
    this.eventQueue = this.eventQueue.then(async () => {
      for (const subscriber of this.registrations.subscribers) {
        try {
          await subscriber(event);
        } catch (error) {
          this.errors.push(error);
        }
      }
    });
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

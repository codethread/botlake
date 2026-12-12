import type { StandardJSONSchemaV1, StandardSchemaV1 } from "@standard-schema/spec";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { z } from "zod";

import { Fault, type Json } from "./core/json.ts";
import type { Predicate } from "./core/query.ts";
import type { Command } from "./runtime/command-line.ts";
import type {
  Context,
  Extension,
  Invocation,
  Op,
  Peers,
  Processes,
  RuntimeExtension,
} from "./runtime/context.ts";
import {
  bindLegacyInstance,
  invokeStandardOp,
  runLakeEffect,
  runSignalledLakeEffect,
  streamAsIterable,
} from "./runtime/effect-bridge.ts";
import type { NativeRegistration } from "./runtime/extension-definition.ts";
import { createPeerCustody, requestPeer } from "./runtime/peer-custody.ts";
import type { PeerFault } from "./runtime/peer-fault.ts";
import type { PeerRequest } from "./runtime/peer-socket.ts";
import type { Settled } from "./runtime/transaction.ts";

// R1 removal: drop these five root re-exports and their composition fixtures once
// old extension callers have moved. The R1 runtime still composes jsonSchema for
// legacy events, host calls and eval.
export const jsonSchema = z.compile(z.json());

export const attributesSchema = z.compile(z.record(z.string().min(1), jsonSchema));

const fieldSchema = z.compile(
  z.union([
    z.enum(["id", "title", "state", "created_at", "updated_at", "revision"]),
    z.strictObject({ attr: z.string().min(1), path: z.array(z.string().min(1)).default([]) }),
  ]),
);

const valueSchema = z.compile(z.union([jsonSchema, z.strictObject({ param: z.string().min(1) })]));

const predicateDefinition: z.ZodType<Predicate> = z.lazy(() =>
  z.union([
    z.strictObject({ op: z.enum(["and", "or"]), args: z.array(predicateDefinition).min(1) }),
    z.strictObject({ op: z.literal("not"), arg: predicateDefinition }),
    z.strictObject({ op: z.enum(["exists", "missing"]), field: fieldSchema }),
    z.strictObject({
      op: z.enum(["=", "!=", "<", "<=", ">", ">=", "in"]),
      field: fieldSchema,
      value: valueSchema,
    }),
    z.strictObject({
      op: z.literal("edge"),
      direction: z.enum(["in", "out"]),
      relation: z.string().min(1),
      where: predicateDefinition.optional(),
    }),
  ]),
);
// Initialize the recursive definition before eager compilation resolves its lazy getter.
export const predicateSchema = z.compile(predicateDefinition);

const stateSchema = z.compile(z.enum(["active", "closed", "replaced"]));

const rowSchema = z.compile(
  z.strictObject({
    id: z.string(),
    title: z.string(),
    state: stateSchema,
    created_at: z.string(),
    updated_at: z.string(),
    revision: z.number(),
  }),
);

const referenceSchema = z.compile(
  z.strictObject({
    lakeId: z.uuid(),
    workspace: z.string().min(1),
    nodeId: z.string().min(1),
    revision: z.number().int().positive(),
    observedAt: z.number(),
    status: z.enum(["current", "stale", "missing"]),
    kind: z.string().min(1).nullable(),
  }),
);
const nullableReferenceSchema = z.compile(referenceSchema.nullable());
export const nodeSchema = z.compile(
  rowSchema.extend({ attributes: attributesSchema, reference: nullableReferenceSchema }),
);

const patchSchema = z.compile(
  z.strictObject({
    title: z.string().trim().min(1).optional(),
    state: stateSchema.exclude(["replaced"]).optional(),
    attributes: attributesSchema.optional(),
    expectedRevision: z.number().int().positive().optional(),
  }),
);

const edgeOpSchema = z.compile(
  z.discriminatedUnion("op", [
    z.strictObject({
      op: z.literal("upsert"),
      from: z.string().min(1),
      to: z.string().min(1),
      relation: z.string().min(1),
      attributes: attributesSchema.default({}),
    }),
    z.strictObject({
      op: z.literal("remove"),
      from: z.string().min(1),
      to: z.string().min(1),
      relation: z.string().min(1),
    }),
  ]),
);

export const batchSchema = z.compile(
  z.strictObject({
    refs: z.record(z.string().min(1), z.string().min(1)).default({}),
    nodes: z.array(patchSchema.extend({ ref: z.string().min(1) })).default([]),
    edges: z.array(edgeOpSchema).default([]),
    burn: z.array(z.string().min(1)).default([]),
  }),
);

// R2 removes runtimeExtension/instance, the executable workspace schemas and the native selection facade.
interface RuntimeExtensionDefinition<T> extends Omit<Extension, "activate"> {
  /** Register this extension and return its context-scoped public implementation. */
  activate(ctx: Context): T | Promise<T>;
}

/** Bind an activation-created implementation without selecting or starting an extension. */
export function runtimeExtension<T>(
  definition: RuntimeExtensionDefinition<T>,
): RuntimeExtension<T> {
  const instances = new WeakMap<Context, { value: T }>();
  return {
    ...definition,
    activate(ctx) {
      return bindLegacyInstance(
        () => definition.activate(ctx),
        (value) => {
          instances.set(ctx, { value });
        },
      );
    },
    instance(ctx) {
      const entry = instances.get(ctx);
      if (entry === undefined)
        throw new Fault(
          "dependency",
          `${definition.name} is not activated in this context; explicitly select this exact binding and declare it in requires`,
        );
      return entry.value;
    },
  };
}

const configSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/u)
    .optional(),
  extensions: z.array(z.string().min(1)).default([]),
});

export const workspaceSchema = z.compile(z.looseObject({ botlake: configSchema }));

export function configJsonSchema(): unknown {
  return z.toJSONSchema(workspaceSchema, { io: "input" });
}

// R1 removal: selectAsLegacy and selectedActivationHost implement selection.activate(ctx) and
// instance(ctx); withLegacyContext is re-exported from index.ts and promise.ts. Remove these
// adapters and their legacy cases in tests/blackbox/service-projection.test.ts, not the
// provider's Promise face or runtime/service-projection.ts.
export const legacyContextAccess = Symbol.for("@botlake/core/legacy-context/v1");
export const selectedActivation = Symbol.for("@botlake/core/selected-activation/v1");

export interface LegacyContextAccess {
  readonly [legacyContextAccess]: () => Context;
}

/** Invoke an R1 helper with this lake's canonical legacy Context. */
export function withLegacyContext<A>(
  lake: LegacyContextAccess,
  run: (ctx: Context) => A & Settled<A>,
): A {
  return run(lake[legacyContextAccess]());
}

export function selectAsLegacy<Face>(name: string, registration: () => NativeRegistration) {
  const instances = new WeakMap<Context, { readonly face: Face }>();
  return {
    activate(this: void, ctx: Context) {
      const activate = ctx[selectedActivation];
      if (activate === undefined)
        throw new Fault("lifecycle", `${name} can activate only as a selected binding`);
      return activate(registration());
    },
    instance(this: void, ctx: Context): Face {
      const instance = instances.get(ctx);
      if (instance === undefined)
        throw new Fault(
          "dependency",
          `${name} is not activated in this context; select this exact binding`,
        );
      return instance.face;
    },
    publish(ctx: Context, face: Face) {
      instances.set(ctx, { face });
    },
    release(this: void, ctx: Context) {
      instances.delete(ctx);
    },
  };
}

/** A spread wrapper can delegate only its own selection, and cannot create another owner. */
export function selectedActivationHost(
  ctx: Context,
  stopping: () => Fault | undefined,
  settle: (run: () => void | Promise<void>) => Effect.Effect<void, unknown>,
) {
  const activated = new WeakMap<NativeRegistration, string>();
  let wrapper:
    | { readonly selection: NativeRegistration; readonly name: string; request(): Promise<void> }
    | undefined;

  Object.defineProperty(ctx, selectedActivation, {
    value(selection: NativeRegistration) {
      const name = activated.get(selection);
      if (name !== undefined)
        throw new Fault("lifecycle", `${name} already activated in this lake`);
      if (stopping() !== undefined || wrapper?.selection !== selection)
        throw new Fault("lifecycle", "Only the selected binding may activate in this lake");
      activated.set(selection, wrapper.name);
      return wrapper.request();
    },
  });

  return {
    activate<A, E>(binding: Extension, selection: NativeRegistration, work: Effect.Effect<A, E>) {
      return binding.activate === selection.facade
        ? Effect.suspend(() => {
            activated.set(selection, binding.name);
            return work;
          })
        : wrap(binding, selection, work);
    },
  };

  function wrap<A, E>(
    binding: Extension,
    selection: NativeRegistration,
    work: Effect.Effect<A, E>,
  ) {
    return Effect.suspend(() => {
      const requested = Deferred.makeUnsafe<void>();
      const completed = Deferred.makeUnsafe<void, unknown>();
      wrapper = {
        selection,
        name: binding.name,
        request() {
          Deferred.doneUnsafe(requested, Effect.void);
          return runLakeEffect(Deferred.await(completed));
        },
      };
      return Effect.all(
        [
          Deferred.await(requested).pipe(
            Effect.andThen(work),
            Effect.asVoid,
            Effect.onExit((exit) => Deferred.done(completed, exit)),
          ),
          settle(() => binding.activate(ctx)).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                activated.has(selection)
                  ? Effect.void
                  : new Fault(
                      "lifecycle",
                      `${binding.name} wrapper did not activate its selected binding`,
                    ),
              ),
            ),
          ),
        ],
        { concurrency: 2, discard: true },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            wrapper = undefined;
          }),
        ),
      );
    });
  }
}

/** R1 Context projection; the live transport belongs to one native service pair per lake. */
export function botlakeServices(
  socket: string,
  workspace: string,
): { peers: Peers; processes: Processes } {
  return projectPeerCustody(createPeerCustody(socket, workspace));
}

export function projectPeerCustody({ peers, processes }: ReturnType<typeof createPeerCustody>): {
  peers: Peers;
  processes: Processes;
} {
  return {
    peers: {
      resolve: (target, options) => runPeer(peers.resolve(target, options), options?.signal),
      call: (target, op, input, options) =>
        runPeer(peers.call(target, op, input, options), options?.signal),
      watch: (target, events, signal) =>
        streamAsIterable(Stream.mapError(peers.watch(target, events), peerAsFault), signal),
    },
    processes: {
      launch: (spec) => runPeer(processes.launch(spec)),
      get: (handle) => runPeer(processes.get(handle)),
      listOwned: (owner) => runPeer(processes.listOwned(owner)),
      cancel: (handle, owner, key) => runPeer(processes.cancel(handle, owner, key)),
      acknowledge: (handle, owner, key) => runPeer(processes.acknowledge(handle, owner, key)),
    },
  };
}

export function botlakeCall(socket: string, request: PeerRequest, signal: AbortSignal) {
  return runPeer(requestPeer(socket, request), signal);
}

function peerAsFault({ code, message, details }: PeerFault): Fault {
  return new Fault(code, message, details);
}

function runPeer<A>(work: Effect.Effect<A, PeerFault>, signal?: AbortSignal): Promise<A> {
  return runSignalledLakeEffect(Effect.mapError(work, peerAsFault), signal);
}

// R1 removal: drop legacy event registration/handler shapes and the Zod overload of root defineEvent.
export type EventPhase = "transactional" | "afterCommit";

/** An inert, typed event handle. Its owner registers it during extension activation. */
export interface EventDefinition<
  S extends z.ZodType = z.ZodType,
  P extends EventPhase = EventPhase,
> {
  name: string;
  phase: P;
  schema: S;
}

export type LegacyEventInput<H extends EventDefinition> = z.input<H["schema"]>;
export type LegacyEventData<H extends EventDefinition> = z.output<H["schema"]>;

export type EventHandler<T, P extends EventPhase> = P extends "transactional"
  ? (data: T) => undefined
  : (data: T) => void | Promise<void>;

/** Authoritative local nodes whose current snapshots should be read again. */
export const nodesChanged = {
  name: "nodes.changed",
  phase: "afterCommit",
  schema: z.object({ ids: z.array(z.string()) }),
} satisfies EventDefinition;

const inputSchema = z.discriminatedUnion("command", [
  z.strictObject({ command: z.literal("list") }),
  z.strictObject({ command: z.literal("show"), name: z.string().min(1) }),
  z.strictObject({ command: z.literal("stream"), events: z.array(z.string()).default([]) }),
]);
export const eventFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), events: z.array(z.string()) }),
  z.strictObject({
    type: z.literal("event"),
    event: z.string(),
    at: z.number(),
    data: jsonSchema,
  }),
]);
export type EventFrame = z.infer<typeof eventFrameSchema>;

/** R1 wire v1 event discovery and streaming. The publisher lives in event-delivery.ts. */
export function eventOperation(events: {
  list(): { name: string; phase: EventPhase }[];
  show(name: string): { name: string; phase: EventPhase; schema: Json };
  stream(names: string[], signal: AbortSignal): AsyncIterable<EventFrame>;
}) {
  return defineOp({
    name: "events",
    input: inputSchema,
    output: jsonSchema,
    jsonSchema: { input: inputSchema, output: jsonSchema },
    about: [
      "Core and selected extensions declare event contracts. Transactional hooks run in-process only.",
      "After-commit notifications invalidate reads without durable replay or a durable cursor.",
      "Streams are live only, and a slow consumer is disconnected.",
    ].join(" "),
    primer: [
      "Stream committed notifications with events stream, optionally repeating --event NAME.",
      "Wait for ready before reading an initial snapshot. Notifications invalidate cached reads; refetch on reconnect.",
    ].join(" "),
    cli: {
      description: "Registered event contracts and live committed notifications",
      commands: {
        list: { description: "List registered event names and phases" },
        show: {
          description: "Read one event payload schema and phase",
          positionals: [{ name: "name", type: "string", required: true }],
        },
        stream: {
          description: "Stream ready then event frames as JSONL; live only, no replay",
          flags: {
            event: {
              key: "events",
              type: "string",
              multiple: true,
              description:
                "After-commit event names; omitted subscribes to all after-commit events",
            },
          },
        },
      },
    },
    deadline: "unbounded",
    stream: true,
    handler: (input, _ctx, request) => {
      if (input.command === "list") return events.list();
      if (input.command === "show") return events.show(input.name);
      return events.stream(input.events, request.signal);
    },
  });
}

export function legacyEventCodec(schema: z.ZodType) {
  return {
    snapshot(data: unknown) {
      const wire: unknown = structuredClone(schema.parse(data));
      return { wire, copy: () => structuredClone(wire) };
    },
    schema: (): unknown => z.toJSONSchema(schema, { io: "output" }),
  };
}

// R1 removal: defineOp, its Context/Invocation signature and the Standard Schema invoke/stream adapter.
export function defineOp<I extends StandardSchemaV1, O extends StandardSchemaV1>(descriptor: {
  name: string;
  input: I;
  output: O;
  /** Omit for JSON-only peer operations excluded from CLI discovery. */
  cli?: Command;
  about?: string;
  primer?: string;
  dependencies?: string[];
  /** Whether this operation may return a stream; other command branches may return one result. */
  stream?: boolean;
  deadline?: Op["deadline"];
  jsonSchema?: { input: StandardJSONSchemaV1; output: StandardJSONSchemaV1 };
  handler(
    input: StandardSchemaV1.InferOutput<I>,
    ctx: Context,
    request: Invocation,
  ):
    | StandardSchemaV1.InferInput<O>
    | AsyncIterable<StandardSchemaV1.InferInput<O>>
    | Promise<StandardSchemaV1.InferInput<O> | AsyncIterable<StandardSchemaV1.InferInput<O>>>;
}): Op {
  const { jsonSchema: metadata } = descriptor;
  return {
    name: descriptor.name,
    cli: descriptor.cli,
    about: descriptor.about ?? descriptor.cli?.description,
    primer: descriptor.primer,
    dependencies: descriptor.dependencies ?? [],
    stream: descriptor.stream ?? false,
    deadline: descriptor.deadline ?? "standard",
    jsonSchema:
      metadata === undefined
        ? undefined
        : () => ({
            input: metadata.input["~standard"].jsonSchema.input({
              target: "draft-2020-12",
            }),
            output: metadata.output["~standard"].jsonSchema.output({
              target: "draft-2020-12",
            }),
          }),
    invoke(input, ctx, request) {
      return invokeStandardOp(descriptor, input, ctx, request);
    },
  };
}

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { z } from "zod";

import { Fault } from "./core/json.ts";
import type { Predicate } from "./core/query.ts";
import type { Context, Extension, Peers, Processes, RuntimeExtension } from "./runtime/context.ts";
import {
  bindLegacyInstance,
  runSignalledLakeEffect,
  streamAsIterable,
} from "./runtime/effect-bridge.ts";
import { createPeerCustody, requestPeer } from "./runtime/peer-custody.ts";
import type { PeerFault } from "./runtime/peer-fault.ts";
import type { PeerRequest } from "./runtime/peer-socket.ts";

// R1 removal: drop these five root re-exports and their composition fixtures once
// old extension callers have moved. The R1 runtime still composes jsonSchema for
// events, CLI metadata, host calls, eval and bins.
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

export function activateNativeSelectionAsLegacy(): never {
  throw new Fault(
    "lifecycle",
    "Select the native binding directly in createLake or Runtime.start. Wrapping native activate(ctx) in lake.ts is not supported until task 957.",
  );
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

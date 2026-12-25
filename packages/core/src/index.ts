export { Graph } from "./core/store.ts";
export {
  attributesSchema,
  batchSchema,
  jsonSchema,
  nodeSchema,
  predicateSchema,
} from "./compat-r1.ts";
export * as schemas from "./core/schemas.ts";
export { nodeId } from "./core/node-id.ts";
export { dependencyAttributes, noteAttributes, noteRelations } from "./core/node-model.ts";

export type {
  Node,
  Reference,
  ReferenceSource,
  ReferenceSnapshot,
  ReferenceSelection,
  ReferenceScope,
  ReferencePage,
  NodeSnapshot,
  NodeSummary,
  Edge,
  Mutation,
  Patch,
  Guard,
  GraphEvent,
  Selection,
} from "./core/store.ts";
export { Fault, isFault, canonical, encode, requireValue } from "./core/json.ts";

export type { Json, Attributes } from "./core/json.ts";
export { sql } from "./core/sql.ts";
export { compileQuery, q } from "./core/query.ts";

export type { Field, Predicate, QueryParameter, NamedQuery } from "./core/query.ts";
export { Runtime, isStream } from "./runtime/runtime.ts";

export type {
  Context,
  Extension,
  RuntimeExtension,
  Resource,
  Processes,
  ProcessFact,
  ProcessSpec,
  Peers,
  PeerCallOptions,
} from "./runtime/context.ts";
export { defineOp, runtimeExtension, withLegacyContext } from "./compat-r1.ts";
export type { Call } from "./runtime/operations.ts";
export { brief, priming } from "./runtime/operation-primers.ts";
export type { PrimerCallback } from "./runtime/operation-primers.ts";
export {
  defineEvent,
  type EventDefinition as NativeEventDefinition,
} from "./runtime/event-delivery.ts";
export type { EventDefinition, EventHandler, EventPhase } from "./runtime/events.ts";
export type { EventFrame } from "./runtime/events.ts";

export type { Op, Invocation } from "./runtime/context.ts";

export type { Command } from "./runtime/command-line.ts";

export type { Bin } from "./runtime/executables.ts";
export { ManualClock, systemClock } from "./runtime/clock.ts";

export type { Clock } from "./runtime/clock.ts";
export { awake, SleptThrough } from "./sleep/awake.ts";
export { SuspensionUnsupported } from "./sleep/evidence.ts";
export { configJsonSchema, workspaceSchema } from "./compat-r1.ts";
export {
  createLake,
  loadWorkspace,
  coreVersion,
  lakeWireVersion,
} from "./runtime/workspace-config.ts";
export type {
  LakeDefinition,
  WorkspaceConfig,
  WorkspaceInfo,
  ExtensionInfo,
} from "./runtime/workspace-config.ts";
export { defineExtension, optional } from "./runtime/extension-definition.ts";
export type { Definition, Lake, Optional } from "./runtime/extension-definition.ts";
export type { ReadTx, Tx } from "./runtime/transaction.ts";
export type { NativeProjection, PromiseProjection } from "./runtime/service-projection.ts";
export { defineWake, type WakeDefinition } from "./wakes/definition.ts";
export type { Host, Outcome } from "./runtime/extension-lifetime.ts";
export { PeerFault } from "./runtime/peer-fault.ts";
export type { Peers as NativePeers, Processes as NativeProcesses } from "./runtime/peer-custody.ts";

/**
 * The member registry: every member's lifecycle snapshot by canonical path. Each membership change
 * passes through `apply`, so a transition and the visibility it implies happen together. Only
 * published members (ready, or draining until they exit) are visible to routing, listings and the
 * name-collision check; every other state is for inspection only.
 */
import { isAbsolute, join } from "node:path";

import * as Result from "effect/Result";

import type { CustodySnapshot } from "../custody-status.ts";
import { protocolVersion } from "../wire/client.ts";
import { type GoJson, Struct } from "../wire/encode.ts";
import { goValue } from "../wire/go-value.ts";
import {
  createMember,
  type Env,
  isPublished,
  type MemberEvent,
  type MemberSnapshot,
  step,
  type Step,
} from "./member.ts";

export interface Registry {
  readonly members: ReadonlyMap<string, MemberSnapshot>;
  /** Set once shutdown begins: starts and restarts are refused, and an exit removes its member. */
  readonly stopping: boolean;
}

/** A published member. */
export interface Member {
  readonly path: string;
  readonly name: string;
  readonly coreVersion: string;
  readonly lakeWireVersion: number;
  readonly env: Env;
  readonly generation: string;
  readonly pid: number;
  /** The ready reply's info object, as received. */
  readonly info: Uint8Array | undefined;
}

/** A member event without the facts only the registry knows. */
export type RegistryEvent =
  | Exclude<MemberEvent, { readonly type: "REPLY" | "EXIT" }>
  | Omit<Extract<MemberEvent, { readonly type: "REPLY" }>, "nameTaken">
  | Omit<Extract<MemberEvent, { readonly type: "EXIT" }>, "recover">;

export const emptyRegistry: Registry = { members: new Map(), stopping: false };

export function beginShutdown(registry: Registry): Registry {
  return { ...registry, stopping: true };
}

/**
 * Applies one event to the member at `path`, creating it for a START. Facts are completed with
 * what only the registry knows: whether a prepared name is taken, and whether an exit may
 * recover. A member that stops is forgotten; a failed one stays for inspection until restarted.
 */
export function apply(
  registry: Registry,
  path: string,
  event: RegistryEvent,
): { readonly registry: Registry; readonly step: Step } {
  const current = registry.members.get(path) ?? createMember(path);
  if (registry.stopping && (event.type === "START" || event.type === "RESTART"))
    return { registry, step: { snapshot: current, commands: [], accepted: false } };
  const result = step(current, complete(registry, path, event));
  if (!result.accepted) return { registry, step: result };
  const members = new Map(registry.members);
  if (result.snapshot.value === "stopped") members.delete(path);
  else members.set(path, result.snapshot);
  return { registry: { ...registry, members }, step: result };
}

/** The published member at a canonical path. */
export function member(registry: Registry, path: string): Member | undefined {
  const snapshot = registry.members.get(path);
  return snapshot === undefined ? undefined : view(snapshot);
}

/** Published members sorted by path, as Go sorts them. */
export function published(registry: Registry): readonly Member[] {
  return visible(registry).toSorted((a, b) => compareBytes(a.path, b.path));
}

/** Go keeps exited lakes in the restart snapshot until their recovery takes the lifecycle lock. */
export function hostRestartMembers(registry: Registry): readonly Pick<Member, "path" | "env">[] {
  return [...registry.members.values()]
    .filter((snapshot) => isPublished(snapshot) || snapshot.value === "recovering")
    .map(({ context: { path, env } }) => ({ path, env }))
    .toSorted((a, b) => compareBytes(a.path, b.path));
}

/**
 * Go's route rule. A target that is not path-like names a published member; otherwise, or when
 * no name matches, it is a path resolved against `cwd` and canonicalised by `canonical`, which
 * returns undefined when the path cannot be resolved.
 */
export function resolve(
  registry: Registry,
  target: string,
  cwd: string,
  canonical: (path: string) => string | undefined,
): Result.Result<Member, string> {
  const pathLike = isAbsolute(target) || target === "." || target === ".." || target.includes("/");
  const named =
    pathLike || target === ""
      ? undefined
      : visible(registry).find((candidate) => candidate.name === target);
  if (named !== undefined) return Result.succeed(named);
  const canonicalPath = canonical(isAbsolute(target) || cwd === "" ? target : join(cwd, target));
  const found = canonicalPath === undefined ? undefined : member(registry, canonicalPath);
  return found === undefined ? Result.fail(`unknown workspace: ${target}`) : Result.succeed(found);
}

// Projections, each in the shape Go's handler encodes.

/** `lake-resolve`, `lake-start`, `lake-stop` and `lake-restart`: Go's `Member` struct. */
export function memberResult(found: Member): GoJson {
  return new Struct({
    path: found.path,
    name: found.name,
    coreVersion: found.coreVersion,
    lakeWireVersion: found.lakeWireVersion,
  });
}

/** `lake-list`. */
export function lakeList(registry: Registry): GoJson {
  return published(registry).map((found) => memberResult(found));
}

/** `lake-status`. */
export function lakeStatus(found: Member): GoJson {
  return {
    path: found.path,
    name: found.name,
    ready: true,
    coreVersion: found.coreVersion,
    lakeWireVersion: found.lakeWireVersion,
    pid: found.pid,
  };
}

/** `lake-info`: the ready info object, re-encoded as the Go map it was decoded into. */
export function lakeInfo(found: Member): GoJson {
  return found.info === undefined ? null : goValue(found.info);
}

/** `host-status`. Go reports one member's Core version; with several, it picks any of them. */
export function hostStatus(registry: Registry): GoJson {
  const members = published(registry);
  return { coreVersion: members[0]?.coreVersion ?? "", members: members.length };
}

/** What the supervisor knows about itself, reported by `status` and `inspect`. */
export interface SupervisorFacts {
  readonly pid: number;
  readonly runtimeVersion: string;
  readonly botlakeVersion: string;
  readonly supervisorBuildId: string;
  readonly addonPath: string;
}

/** `status`, including the placeholder fields of the retired Bun host. */
export function status(
  registry: Registry,
  facts: SupervisorFacts,
  custody: CustodySnapshot,
): GoJson {
  const members = published(registry);
  return {
    pid: facts.pid,
    botlakeVersion: facts.botlakeVersion,
    supervisorBuildId: facts.supervisorBuildId,
    protocolVersion,
    hostPid: 0,
    hostReady: true,
    hostError: "",
    lakePids: Object.fromEntries(members.map((found) => [found.path, found.pid])),
    members: members.map((found) => memberResult(found)),
    activeProcesses: Object.fromEntries(
      Object.entries(custody.activeProcesses).map(([path, processes]) => [
        path,
        processes.map(({ handle, owner, key }) => new Struct({ handle, owner, key })),
      ]),
    ),
    ...(Object.keys(custody.custodyFaults).length > 0
      ? { custodyFaults: custody.custodyFaults }
      : {}),
  };
}

// -- Private helpers --

function complete(registry: Registry, path: string, event: RegistryEvent): MemberEvent {
  if (event.type === "REPLY") {
    const nameTaken = visible(registry).some(
      (other) => other.path !== path && other.name === event.reply.name,
    );
    return { ...event, nameTaken };
  }
  if (event.type === "EXIT") return { ...event, recover: !registry.stopping };
  return event;
}

function visible(registry: Registry): Member[] {
  return [...registry.members.values()]
    .map((snapshot) => view(snapshot))
    .filter((found): found is Member => found !== undefined);
}

function view(snapshot: MemberSnapshot): Member | undefined {
  const { context } = snapshot;
  if (!isPublished(snapshot) || context.prepared === undefined || context.pid === undefined)
    return undefined;
  return {
    path: context.path,
    name: context.prepared.name,
    coreVersion: context.prepared.coreVersion,
    lakeWireVersion: context.prepared.wireVersion,
    env: context.env,
    generation: context.generation,
    pid: context.pid,
    info: context.info,
  };
}

const encoder = new TextEncoder();

/** Go orders strings by their UTF-8 bytes. */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(encoder.encode(a), encoder.encode(b));
}

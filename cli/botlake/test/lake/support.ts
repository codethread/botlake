/** Drives members from event lists, and builds lake replies. */
import {
  createMember,
  type ExitStatus,
  type MemberCommand,
  type MemberEvent,
  type MemberSnapshot,
  step,
} from "../../src/domain/lake/member.ts";
import type { LakeReply } from "../../src/domain/wire/lake.ts";

export const path = "/lakes/alpha";
export const name = "alpha";
export const coreVersion = "1.2.3";

const encoder = new TextEncoder();

export function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

export function text(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

export function reply(fields: Partial<LakeReply> & Pick<LakeReply, "kind">): LakeReply {
  return {
    v: 1,
    generation: "g1",
    wireVersion: 0,
    name: "",
    coreVersion: "",
    info: undefined,
    phase: "",
    error: undefined,
    ...fields,
  };
}

export function prepared(
  generation = "g1",
  fields: Partial<LakeReply> = {},
  nameTaken = false,
): MemberEvent {
  return {
    type: "REPLY",
    generation,
    nameTaken,
    reply: reply({ kind: "prepared", generation, wireVersion: 1, name, coreVersion, ...fields }),
  };
}

export function ready(generation = "g1", info?: object): MemberEvent {
  return {
    type: "REPLY",
    generation,
    nameTaken: false,
    reply: reply({
      kind: "ready",
      generation,
      info: bytes(JSON.stringify(info ?? { name, coreVersion, path })),
    }),
  };
}

export function lakeReply(generation: string, fields: Parameters<typeof reply>[0]): MemberEvent {
  return { type: "REPLY", generation, nameTaken: false, reply: reply({ generation, ...fields }) };
}

export const clean: ExitStatus = { code: 0, signal: null };

export function exit(generation = "g1", status: ExitStatus = clean, recover = true): MemberEvent {
  return { type: "EXIT", generation, status, recover };
}

export interface Driven {
  readonly snapshot: MemberSnapshot;
  /** Commands of each step, in order. */
  readonly steps: readonly (readonly MemberCommand[])[];
  readonly accepted: readonly boolean[];
}

export function drive(events: readonly MemberEvent[], from = createMember(path)): Driven {
  let snapshot = from;
  const steps: MemberCommand[][] = [];
  const accepted: boolean[] = [];
  for (const event of events) {
    const result = step(snapshot, event);
    snapshot = result.snapshot;
    steps.push([...result.commands]);
    accepted.push(result.accepted);
  }
  return { snapshot, steps, accepted };
}

/** A member that is ready at generation g1. */
export function readyMember(): MemberSnapshot {
  return drive([
    { type: "START", env: { A: "1" } },
    { type: "SPAWNED", generation: "g1", pid: 101 },
    prepared(),
    { type: "ACTIVATED", generation: "g1" },
    ready(),
  ]).snapshot;
}

/** Command types of each step, for compact tables. */
export function types(driven: Driven): string[][] {
  return driven.steps.map((commands) => commands.map((command) => command.type));
}

/** The last settle command, if any. */
export function settled(driven: Driven): MemberCommand | undefined {
  return driven.steps.flat().findLast((command) => command.type === "settle");
}

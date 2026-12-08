/** Reads the Go supervisor's captured vectors, with their shapes checked. */
import lifecycleGo from "../vectors/lifecycle/go.json";
import wireGo from "../vectors/wire/go.json";

type Observation = Readonly<Record<string, unknown>>;

export function observation(name: string): Observation {
  const found = lifecycleGo.find((entry) => entry.case === name);
  if (found === undefined) throw new Error(`missing lifecycle case ${name}`);
  return found.observation;
}

/** The `frames` of an observation, or of one of its members. */
export function frames(value: unknown): string[] {
  const list = member(value, "frames");
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string"))
    throw new Error("frames must be strings");
  return list;
}

/** The control lines an observation recorded, as JSON values. */
export function controls(value: Observation): unknown[] {
  const list = value["control"];
  if (!Array.isArray(list)) throw new TypeError("control must be an array");
  return list;
}

export function wireReply(name: string): string {
  const reply = member(wireGo.find((entry) => entry.case === name)?.observation, "reply");
  if (typeof reply !== "string") throw new TypeError(`missing wire case ${name}`);
  return reply;
}

function member(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value))
    throw new Error(`expected a ${key} member`);
  const found: unknown = Reflect.get(value, key);
  return found;
}

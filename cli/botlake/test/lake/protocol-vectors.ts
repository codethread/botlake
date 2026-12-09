import lifecycle from "../vectors/lifecycle/protocol.json";
import projections from "../vectors/wire/projections.json";

export function observation(name: string): Readonly<Record<string, unknown>> {
  const entry = Object.entries(lifecycle).find(([key]) => key === name);
  if (entry === undefined) throw new Error(`missing lifecycle case ${name}`);
  return entry[1];
}

export function frames(value: unknown): string[] {
  const list =
    value !== null && typeof value === "object" && "frames" in value ? value.frames : undefined;
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string"))
    throw new Error("frames must be strings");
  return list;
}

export function controls(value: Readonly<Record<string, unknown>>): unknown[] {
  const list = value["control"];
  if (!Array.isArray(list)) throw new TypeError("control must be an array");
  return list;
}

export function wireReply(name: keyof typeof projections): string {
  return projections[name];
}

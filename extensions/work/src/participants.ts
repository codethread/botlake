import type { Graph } from "@botlake/core";
import { resolveIdentity } from "@botlake/extension-identity";

import type { WorkData } from "./node-model.ts";
import type { Participant } from "./types.ts";

interface Appearance {
  name: string;
  role: string;
  at: string;
}

/** Everyone an item's own records name: its creator, then by first appearance. */
export function participants(graph: Graph, data: WorkData): Participant[] {
  const roles = new Map<string, Set<string>>();
  if (data.kind !== "gate" && data.creator.status === "recorded")
    roles.set(data.creator.by, new Set(["creator"]));
  for (const { name, role } of appearances(data).toSorted((a, b) => a.at.localeCompare(b.at)))
    roles.set(name, (roles.get(name) ?? new Set()).add(role));
  return [...roles].map(([name, recorded]) => {
    const identity = resolveIdentity(graph, name);
    return {
      name,
      roles: [...recorded],
      ...(identity === undefined
        ? { kind: "named" as const }
        : { kind: "identity" as const, nodeId: identity.id }),
    };
  });
}

// -- Private helpers --

function appearances(data: WorkData): Appearance[] {
  const found: Appearance[] = [];
  const add = (role: string, { by, at }: { by: string; at: string }): void => {
    found.push({ name: by, role, at });
  };
  if (data.kind === "task") {
    for (const { assignee, by, at, release } of data.assignments) {
      add("assignee", { by: assignee, at });
      if (by !== assignee) add("assigner", { by, at });
      if (release !== null && release.by !== assignee) add("releaser", release);
    }
    for (const { changes, ...authored } of data.criteria) {
      add("criteria", authored);
      for (const change of changes) add("criteria", change);
    }
    if (data.purpose === "implementation") {
      if (data.delivery.status === "recorded") add("deliverer", data.delivery);
      if ("by" in data.acceptance) add("decider", data.acceptance);
    }
    if (data.purpose === "review" && data.assessment.status === "recorded")
      add("assessor", data.assessment);
  }
  for (const entry of data.closures) add("closer", entry);
  for (const entry of data.reopenings) add("reopener", entry);
  for (const entry of data.abandonments) add("abandoner", entry);
  return found;
}

import type { Graph } from "../core/store.ts";
import { systemClock, type Clock } from "./clock.ts";
import { Scheduler } from "./scheduler.ts";

export function selectClock(clock: Clock | undefined): Clock {
  return clock ?? systemClock;
}

export function constructScheduler(
  graph: Graph,
  clock: Clock,
  report: (error: unknown) => void,
): Scheduler {
  return new Scheduler(graph, clock, report);
}

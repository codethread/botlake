import type { Graph } from "../core/store.ts";
import { Scheduler } from "../wakes/scheduler.ts";
import { systemClock, type Clock } from "./clock.ts";

export function selectClock(clock: Clock | undefined): Clock {
  return clock ?? systemClock;
}

export function constructScheduler(
  graph: Graph,
  clock: Clock,
  report: (error: Error) => void,
  fatal: (error: Error) => void,
): Scheduler {
  return new Scheduler(graph, clock, report, fatal);
}

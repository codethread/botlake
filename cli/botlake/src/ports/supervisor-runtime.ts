import * as Context from "effect/Context";

import type { SupervisorFacts as Facts } from "../domain/lake/registry.ts";

export interface MemoryStats {
  readonly rss: number;
  readonly heapTotal: number;
  readonly heapUsed: number;
  readonly external: number;
  readonly arrayBuffers: number;
}

export const SupervisorFacts = Context.Service<Facts>("botlake/SupervisorFacts");

export const SupervisorMemory = Context.Service<() => MemoryStats>("botlake/SupervisorMemory");

/** Fresh generation and invocation IDs: 32 lowercase hex digits. */
export const SupervisorIds = Context.Service<() => string>("botlake/SupervisorIds");

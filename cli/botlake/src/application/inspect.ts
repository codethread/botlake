import type { Json } from "effect/Schema";

import type { CustodySnapshot } from "../domain/custody-status.ts";
import type { SupervisorFacts } from "../domain/lake/registry.ts";
import type { ListenerStats } from "../ports/listener.ts";
import type { LogStats } from "../ports/logging.ts";
import type { MemoryStats, NativeDiagnostics } from "../ports/supervisor-runtime.ts";
import type { TraceStats } from "../ports/tracing.ts";
import { inspectIdentity, inspectPath, inspectionSampleLimit } from "./inspection-limits.ts";
import type { MemberOperations } from "./members.ts";
import type { CountedTransport } from "./upstream-limit.ts";

interface InspectOptions {
  readonly tracing: TraceStats;
  readonly logging: LogStats;
  readonly native: NativeDiagnostics;
  readonly facts: SupervisorFacts;
  readonly uptimeMs: number;
  readonly memory: MemoryStats;
  readonly members: Pick<MemberOperations, "inspect">;
  readonly transport: Pick<CountedTransport, "gauge" | "bufferedBytes">;
  readonly listener: () => ListenerStats;
  readonly custody: CustodySnapshot;
}

/** The caller supplies completed custody facts. All other reads are synchronous and lock-free. */
export function buildInspectSnapshot(options: InspectOptions) {
  const { facts, members, transport, listener, custody } = options;
  const memberSnapshot = members.inspect();
  const { connections, handlers, bufferedBytes: listenerBytes } = listener();
  const { open, limit, refused } = transport.gauge();
  const upstreamBytes = transport.bufferedBytes();
  return {
    pid: facts.pid,
    runtime: "bun",
    runtimeVersion: facts.runtimeVersion,
    botlakeVersion: facts.botlakeVersion,
    supervisorBuildId: facts.supervisorBuildId,
    addonPath: facts.addonPath,
    uptimeMs: options.uptimeMs,
    memberCount: memberSnapshot.memberCount,
    membersOmitted: memberSnapshot.membersOmitted,
    members: memberSnapshot.members,
    invocations: memberSnapshot.invocations,
    logging: options.logging,
    tracing: { ...options.tracing },
    native: { ...options.native },
    listener: { connections, handlers, bufferedBytes: listenerBytes },
    upstream: { open, limit, refused, bufferedBytes: upstreamBytes },
    bufferedBytes: listenerBytes + upstreamBytes + memberSnapshot.invocations.bufferedBytes,
    custody: inspectCustody(custody),
    memory: { ...options.memory },
  } satisfies Json;
}

function inspectCustody(custody: CustodySnapshot) {
  let activeProcesses = 0;
  const sample = [];
  for (const [workspace, processes] of Object.entries(custody.activeProcesses)) {
    activeProcesses += processes.length;
    for (const process of processes) {
      if (sample.length === inspectionSampleLimit) break;
      sample.push({
        workspace: inspectPath(workspace),
        owner: inspectIdentity(process.owner),
        key: inspectIdentity(process.key),
        handle: inspectIdentity(process.handle),
      });
    }
  }
  // A fault may carry arbitrary native panic text. Report where it happened, not the text.
  const faultedWorkspaces = Object.keys(custody.custodyFaults);
  return {
    activeProcesses,
    processSample: sample,
    processesOmitted: activeProcesses - sample.length,
    faultedWorkspaces: faultedWorkspaces.length,
    faultSample: faultedWorkspaces.slice(0, inspectionSampleLimit).map((path) => inspectPath(path)),
  };
}

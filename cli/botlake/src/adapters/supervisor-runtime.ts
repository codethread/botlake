import { randomBytes } from "node:crypto";

import * as Layer from "effect/Layer";

import {
  InspectNative,
  SupervisorFacts,
  SupervisorIds,
  SupervisorMemory,
} from "../ports/supervisor-runtime.ts";
import { addonPath, loadNative } from "./native.ts";

export const supervisorIdsLayer = Layer.succeed(SupervisorIds, () =>
  randomBytes(16).toString("hex"),
);

export const inspectNativeLayer = Layer.succeed(InspectNative, () =>
  loadNative().nativeDiagnostics(),
);

export const supervisorMemoryLayer = Layer.succeed(SupervisorMemory, () => {
  const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapTotal, heapUsed, external, arrayBuffers };
});

export function supervisorFactsLayer(botlakeVersion: string, supervisorBuildId: string) {
  return Layer.sync(SupervisorFacts, () => ({
    addonPath: addonPath(),
    pid: process.pid,
    runtimeVersion: Bun.version,
    botlakeVersion,
    supervisorBuildId,
  }));
}

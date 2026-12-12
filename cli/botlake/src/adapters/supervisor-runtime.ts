import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";

import * as Layer from "effect/Layer";

import { supportsEarlyStreamRevocation } from "../domain/lake/stream-revocation.ts";
import {
  CoreStreamRevocation,
  InspectNative,
  SupervisorFacts,
  SupervisorIds,
  SupervisorMemory,
} from "../ports/supervisor-runtime.ts";
import { addonPath, loadNative } from "./native.ts";

export const supervisorIdsLayer = Layer.succeed(SupervisorIds, () =>
  randomBytes(16).toString("hex"),
);

export const coreStreamRevocationLayer = Layer.succeed(CoreStreamRevocation, (version) =>
  supportsEarlyStreamRevocation(version, (left, right) => Bun.semver.order(left, right)),
);

export const inspectNativeLayer = Layer.succeed(InspectNative, () =>
  loadNative().nativeDiagnostics(),
);

export const supervisorMemoryLayer = Layer.succeed(SupervisorMemory, () => {
  const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapTotal, heapUsed, external, arrayBuffers };
});

export function supervisorFactsLayer(
  home: string,
  botlakeVersion: string,
  supervisorBuildId: string,
) {
  return Layer.sync(SupervisorFacts, () => ({
    // The application layer is built after the listener home has been created.
    home: realpathSync(home),
    addonPath: addonPath(),
    pid: process.pid,
    runtimeVersion: Bun.version,
    botlakeVersion,
    supervisorBuildId,
  }));
}

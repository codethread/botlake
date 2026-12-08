import * as Context from "effect/Context";

import type { ValidEnvChange } from "../domain/env.ts";

/** The child environment, not the caller's lake environment or the Bun VM environment. */
export interface SupervisorEnvPort {
  readonly snapshot: () => Readonly<Record<string, string>>;
  readonly change: (change: ValidEnvChange) => void;
}

export class SupervisorEnv extends Context.Service<SupervisorEnv, SupervisorEnvPort>()(
  "botlake/SupervisorEnv",
) {}

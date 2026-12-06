import type { ValidEnvChange } from "../domain/env.ts";

/** The child environment, not the caller's lake environment or the Bun VM's process.env. */
export interface SupervisorEnv {
  readonly snapshot: () => Readonly<Record<string, string>>;
  readonly change: (change: ValidEnvChange) => void;
}

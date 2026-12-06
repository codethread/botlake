import type { ValidEnvChange } from "../domain/env.ts";

/** The child environment, not the caller's lake environment or the Bun VM's process.env. */
export interface SupervisorEnv {
  readonly snapshot: () => Readonly<Record<string, string>>;
  readonly change: (change: ValidEnvChange) => void;
}

/** Keep each spawn's environment stable, including across a concurrent env-add or env-remove. */
export function supervisorEnv(initial: NodeJS.ProcessEnv): SupervisorEnv {
  let current = Object.fromEntries(
    Object.entries(initial).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    snapshot: () => current,
    change({ name, value }) {
      if (value === undefined) {
        current = { ...current };
        delete current[name];
      } else current = { ...current, [name]: value };
    },
  };
}

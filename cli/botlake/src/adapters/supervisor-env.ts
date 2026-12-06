import type { SupervisorEnv } from "../ports/supervisor-env.ts";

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

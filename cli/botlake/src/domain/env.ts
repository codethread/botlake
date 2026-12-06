/** `env-add` and `env-remove`: changes to the environment supervisor-launched processes inherit. */
import * as Result from "effect/Result";

import type { EnvChange } from "./wire/client.ts";
import type { GoJson } from "./wire/encode.ts";

export type EnvAction = "add" | "remove";

export interface ValidEnvChange {
  readonly action: EnvAction;
  readonly name: string;
  /** The value to set; undefined to unset. */
  readonly value: string | undefined;
}

/** Go's checks, in Go's order, with its messages. */
export function validateEnvChange(
  operation: "env-add" | "env-remove",
  change: EnvChange,
): Result.Result<ValidEnvChange, string> {
  if (change.name === "" || /[=\0]/u.test(change.name))
    return Result.fail(
      "environment variable name must be nonempty and contain neither '=' nor NUL",
    );
  if (operation === "env-add") {
    if (change.value === undefined)
      return Result.fail("env add requires a value (use an empty string to set an empty value)");
    // Go's os.Setenv refuses this; Bun would accept it, then fail every later spawn.
    if (change.value.includes("\0")) return Result.fail("setenv: invalid argument");
    return Result.succeed({ action: "add", name: change.name, value: change.value });
  }
  if (change.value !== undefined) return Result.fail("env remove takes only a name");
  return Result.succeed({ action: "remove", name: change.name, value: undefined });
}

/** The success result Go returns. */
export function envChangeResult(change: ValidEnvChange): GoJson {
  return { name: change.name, action: change.action };
}

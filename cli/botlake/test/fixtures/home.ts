import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type FixtureEnv = Record<string, string | undefined> & { BL_HOME: string };

/** Pass the disposable supervisor home explicitly, even when the parent exports BL_HOME. */
export function fixtureEnv<T extends Record<string, string | undefined>>(home: string, env: T) {
  return { ...env, BL_HOME: resolve(home) };
}

/** Before a destructive fixture command, verify the responding supervisor, not just the env. */
export function assertFixtureHome(status: unknown, home: string, pid?: number): void {
  assert.partialDeepStrictEqual(
    status,
    { home: realpathSync(home), ...(pid === undefined ? {} : { pid }) },
    `Expected fixture supervisor in ${home}`,
  );
}

export function disruptsSupervisor([command, subcommand]: readonly string[]): boolean {
  return (
    command === "stop" ||
    command === "restart-host" ||
    (command === "lake" && (subcommand === "stop" || subcommand === "restart"))
  );
}

/**
 * The environment the CLI interprets, read through effect/Config. A child's environment is data
 * instead: it is copied whole and never parsed.
 */
import { join } from "node:path";

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

// NO_COLOR, BL_AUDIENCE and the orphan watchdog count when defined but empty. The environment is
// read at the first lookup, not at import.
const provider = ConfigProvider.fromEnv({ preserveEmptyStrings: true });

/** Parse at the point of use, so a command fails only on configuration it needs. */
export const readConfig = <A>(config: Config.Config<A>): A =>
  Effect.runSync(config.parse(provider));

const text = (name: string) => Config.String(name).pipe(Config.withDefault(""));
const defined = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Config.map((value) => Option.isSome(value)),
  );
const invalid = (message: string) =>
  new Config.ConfigError(new Schema.SchemaError(new SchemaIssue.InvalidValue({ message })));

/** The supervisor home: BL_HOME, else ~/.botlake. */
export const homeConfig = Config.all([text("BL_HOME"), text("HOME")]).pipe(
  Config.mapEffect(([home, userHome]) => {
    if (home !== "") return Effect.succeed(home);
    if (userHome !== "") return Effect.succeed(join(userHome, ".botlake"));
    return Effect.fail(invalid("$HOME is not defined"));
  }),
);

export const errorFormatConfig = Config.Literals(
  ["", "plain", "pretty", "json"],
  "BL_ERROR_FORMAT",
).pipe(Config.withDefault("" as const));

export const workspaceConfig = text("BL_WORKSPACE");
export const pwdConfig = text("PWD");
export const noColorConfig = defined("NO_COLOR");
export const audienceConfig = defined("BL_AUDIENCE");
export const noOrphansConfig = defined("BUN_FEATURE_FLAG_NO_ORPHANS");

/** Only start reads the full collector URL; absence disables export. */
export const traceEndpointConfig = Config.String("BL_OTLP_ENDPOINT").pipe(
  Config.option,
  Config.mapEffect(
    Option.match({
      onNone: () => Effect.succeed(null),
      onSome: (value) => {
        const url = URL.parse(value);
        return url !== null && (url.protocol === "http:" || url.protocol === "https:")
          ? Effect.succeed(url.href)
          : Effect.fail(invalid("BL_OTLP_ENDPOINT must be an HTTP(S) URL"));
      },
    }),
  ),
);

/** The caller's whole environment, to seed a child's. */
export function callerEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

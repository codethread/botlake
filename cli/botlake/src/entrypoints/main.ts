import * as BunServices from "@effect/platform-bun/BunServices";
import * as CliConfig from "effect/cli/CliConfig";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { filesystemLayer } from "../adapters/filesystem.ts";
import { botlake, HandlerFailure } from "./cli.ts";
import { checkHomeVariables } from "./config.ts";
import { printFailure } from "./output.ts";

// botlake declares its own --version; wizard and log-level have no use here.
const cli = Layer.mergeAll(
  BunServices.layer,
  filesystemLayer,
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Completions] }),
);

/** effect/cli has already presented usage errors alongside help. */
const report = Effect.fn("main.report")((error: unknown) =>
  Effect.sync(() => {
    const failure = error instanceof HandlerFailure ? error.cause : error;
    if (!CliError.isCliError(failure)) printFailure(failure);
    process.exitCode = 1;
  }),
);

// Not BunRuntime.runMain: its signal handlers would interrupt `start` and `lake eval`, which own
// SIGINT and SIGTERM themselves.
const main = Effect.fn("main.run")(() =>
  checkHomeVariables.pipe(
    Effect.andThen(Command.run(botlake, { version: "" })),
    Effect.provide(cli),
    Effect.catch(report),
  ),
);

await Effect.runPromise(main());

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { loadNative } from "../adapters/native.ts";
import { stderrLogging } from "../adapters/stderr-logging.ts";
import { NotImplemented } from "../domain/errors.ts";

/** Runs the foreground supervisor; the only entrypoint that loads the supervisor graph. */
export async function start(): Promise<number> {
  const program = Effect.sync(loadNative).pipe(
    Effect.andThen(
      Effect.fail(
        new NotImplemented({ message: "botlake start is not implemented in the Bun build" }),
      ),
    ),
    Effect.tapCause((cause) => Effect.logFatal("supervisor exited", cause)),
    Effect.provide(stderrLogging),
  );
  const exit = await Effect.runPromiseExit(program);
  return Exit.isSuccess(exit) ? 0 : 1;
}

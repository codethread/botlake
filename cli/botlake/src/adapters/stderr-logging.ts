import { writeSync } from "node:fs";

import * as Logger from "effect/Logger";

import { jsonLines } from "../application/logging.ts";

/** Logs go to stderr, never stdout, which carries the ready line and command output. */
export const stderrLogging = Logger.layer([
  jsonLines((line) => {
    writeSync(2, line);
  }),
]);

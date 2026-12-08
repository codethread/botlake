import * as Context from "effect/Context";

/** What the stderr logger reports about lines it could not deliver. */
export type LogStats = {
  readonly bufferedBytes: number;
  readonly droppedLines: number;
  readonly lastWriteError: string | null;
};

export class LogInspection extends Context.Service<LogInspection, () => LogStats>()(
  "botlake/LogInspection",
) {}

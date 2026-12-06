/** What the stderr logger reports about lines it could not deliver. */
export type LogStats = {
  readonly bufferedBytes: number;
  readonly droppedLines: number;
  readonly lastWriteError: string | null;
};

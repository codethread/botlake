import { write } from "node:fs";

import * as Logger from "effect/Logger";

import { jsonLines } from "../application/logging.ts";

async function writeStderr(bytes: Buffer): Promise<void> {
  // fs.write runs off the JS thread without changing flags on the inherited file description.
  let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    const count = await new Promise<number>((resolve, reject) => {
      write(2, bytes, start, bytes.length - start, null, (error, written) => {
        if (error === null) resolve(written);
        else reject(error);
      });
    });
    if (count === 0) throw new Error("stderr write made no progress");
    offset += count;
  }
}

/** One FIFO per supervisor. The budget includes the line awaiting its OS write. */
export function stderrLogging(writeLine = writeStderr, limit = 1024 * 1024) {
  const queue: Buffer[] = [];
  let bufferedBytes = 0;
  let droppedLines = 0;
  let reported = 0;
  let lastWriteError: string | null = null;
  let running: Promise<void> | undefined;

  async function attempt(bytes: Buffer) {
    try {
      await writeLine(bytes);
      return true;
    } catch (error) {
      lastWriteError = String(error);
      return false;
    }
  }

  async function drain() {
    for (let bytes = queue.shift(); bytes !== undefined; bytes = queue.shift()) {
      if (!(await attempt(bytes))) droppedLines++;
      else if (droppedLines > reported) {
        const through = droppedLines;
        const notice = {
          time: new Date().toISOString(),
          level: "WARN",
          message: "supervisor log lines dropped",
          droppedLines: through - reported,
        };
        if (await attempt(Buffer.from(`${JSON.stringify(notice)}\n`))) reported = through;
      }
      bufferedBytes -= bytes.length;
    }
    running = undefined;
  }

  function enqueue(line: string) {
    const size = Buffer.byteLength(line);
    if (size > limit - bufferedBytes) {
      droppedLines++;
      return;
    }
    bufferedBytes += size;
    queue.push(Buffer.from(line));
    running ??= drain();
  }
  return {
    enqueue,
    layer: Logger.layer([jsonLines(enqueue)]),
    inspect: () => ({ bufferedBytes, droppedLines, lastWriteError }),
    /** Call after the final producer. A pending OS write can't be cancelled; the caller owns exit. */
    flush: () => running ?? Promise.resolve(),
  };
}

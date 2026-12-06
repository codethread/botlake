import { write } from "node:fs";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { jsonLines } from "../application/logging.ts";

const newline = Buffer.from("\n");

// fs.write runs off the JS thread without changing flags on the inherited file description.
function writePart(bytes: Buffer, offset: number): Promise<number> {
  return new Promise((resolve, reject) => {
    write(2, bytes, offset, bytes.length - offset, null, (error, written) => {
      if (error !== null) reject(error);
      else if (written === 0) reject(new Error("stderr write made no progress"));
      else resolve(written);
    });
  });
}

function stderrWriter() {
  let partial = false;
  return async (bytes: Buffer) => {
    // A nonblocking descriptor can accept a prefix then fail with EAGAIN. Terminate that
    // fragment before the next line; the fragment is lost, but the recovered line is intact.
    if (partial) {
      await writePart(newline, 0);
      partial = false;
    }
    for (let offset = 0; offset < bytes.length;) {
      offset += await writePart(bytes, offset);
      partial = offset < bytes.length;
    }
  };
}

/** One FIFO per supervisor. The budget includes the line awaiting its OS write. */
export function stderrLogging(
  writeLine = stderrWriter(),
  limit = 1024 * 1024,
  exitReserve = limit,
) {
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

  const within = (capacity: number) => (line: string) => {
    const size = Buffer.byteLength(line);
    if (size > capacity - bufferedBytes) {
      droppedLines++;
      return;
    }
    bufferedBytes += size;
    queue.push(Buffer.from(line));
    running ??= drain();
  };
  const enqueue = within(limit);
  // Same FIFO, not priority writes. Only the exiting fiber (and its report children) may
  // consume this headroom; a sibling logging requests cannot crowd out the final diagnosis.
  const terminal = within(limit + exitReserve);
  return {
    enqueue,
    terminal,
    exitLogs: Effect.provideService(Logger.CurrentLoggers, new Set([jsonLines(terminal)])),
    layer: Logger.layer([jsonLines(enqueue)]),
    inspect: () => ({ bufferedBytes, droppedLines, lastWriteError }),
    /** Call after the final producer. A pending OS write can't be cancelled; the caller owns exit. */
    flush: () => running ?? Promise.resolve(),
  };
}

import { fstatSync, write } from "node:fs";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import { LogInspection, type LogStats } from "../ports/logging.ts";
import { traceIds } from "../ports/tracing.ts";

const newline = Buffer.from("\n");
const newlineByte = 0x0a;

/** One OS write carries whatever is already queued, up to this many bytes (the first line always goes). */
const maxBatchBytes = 64 * 1024;

/** Don't combine writes to a pipe: a short source line must retain its PIPE_BUF atomicity. */
function stderrBatchBytes(): number {
  try {
    return fstatSync(2).isFile() ? maxBatchBytes : 0;
  } catch (error) {
    // With no inherited stderr, keep serving and account for EBADF on each actual write.
    if (error instanceof Error && "code" in error && error.code === "EBADF") return 0;
    throw error;
  }
}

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

/** A writer rejects with this when the OS accepted `written` bytes before failing. Any other rejection means none. */
export class WriteFailure extends Error {
  constructor(
    readonly written: number,
    cause: unknown,
  ) {
    super("stderr write failed after a partial write", { cause });
  }
}

/** A writer takes one buffer of whole lines and resolves once all of it is accepted. */
function stderrWriter() {
  let partial = false;
  return async (bytes: Buffer) => {
    // A nonblocking descriptor can accept a prefix then fail with EAGAIN. If that left a line
    // unterminated, terminate it before anything else: the fragment is lost, the next line intact.
    if (partial) {
      await writePart(newline, 0);
      partial = false;
    }
    let offset = 0;
    try {
      while (offset < bytes.length) offset += await writePart(bytes, offset);
    } catch (error) {
      if (offset === 0) throw error;
      partial = bytes[offset - 1] !== newlineByte;
      throw new WriteFailure(offset, error);
    }
  };
}

/** One JSON object per line: time, level, message, then correlation fields and the cause. */
export const jsonLines = (writeLine: (line: string) => void): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    const { timestamp, level, message, annotations, cause } = Logger.formatStructured.log(options);
    const span = Context.getOption(options.fiber.context, Tracer.ParentSpan);
    const ids = Option.isSome(span) ? traceIds(span.value) : {};
    writeLine(
      `${JSON.stringify({ time: timestamp, level, message, ...annotations, ...ids, cause })}\n`,
    );
  });

interface Entry {
  text: string;
  readonly size: number;
}

/**
 * One FIFO per supervisor. The budget includes the batch awaiting its OS write. Each drain
 * step writes the lines already queued as a single buffer (no waiting for more), so a slow
 * descriptor costs one syscall per batch rather than per line.
 */
export function stderrLogging(
  writer?: (bytes: Buffer) => Promise<void>,
  limit = 1024 * 1024,
  exitReserve = limit,
) {
  const batchLimit = writer === undefined ? stderrBatchBytes() : maxBatchBytes;
  const writeBatch = writer ?? stderrWriter();
  // The live region is queue[head..]. Lines are encoded once, when their batch is built;
  // consumed entries release their text immediately and are compacted away in bulk.
  const queue: Entry[] = [];
  let head = 0;
  let bufferedBytes = 0;
  let droppedLines = 0;
  let reported = 0;
  let lastWriteError: string | null = null;
  let running: Promise<void> | undefined;

  async function attempt(bytes: Buffer) {
    try {
      await writeBatch(bytes);
      return true;
    } catch (error) {
      lastWriteError = String(error instanceof WriteFailure ? error.cause : error);
      return false;
    }
  }

  // After a failure the next write carries one line, so a persistently broken descriptor
  // costs one line's bytes per attempt rather than a whole batch's. Success resumes batching.
  let solo = false;

  /** The queued lines that fit one write: as many as fit the cap, and always at least one. */
  function nextBatch() {
    const cap = solo ? 0 : batchLimit;
    let end = head;
    let bytes = 0;
    for (
      let entry = queue[end];
      entry !== undefined && (end === head || bytes + entry.size <= cap);
      entry = queue[++end]
    ) {
      bytes += entry.size;
    }
    return queue.slice(head, end);
  }

  async function drain() {
    for (let batch = nextBatch(); batch.length > 0; batch = nextBatch()) {
      const batchBytes = batch.reduce((sum, entry) => sum + entry.size, 0);
      let accepted = batchBytes;
      let failed = false;
      try {
        await writeBatch(Buffer.from(batch.map((entry) => entry.text).join("")));
      } catch (error) {
        lastWriteError = String(error instanceof WriteFailure ? error.cause : error);
        accepted = error instanceof WriteFailure ? Math.min(error.written, batchBytes) : 0;
        failed = true;
      }
      solo = failed;

      // Lines wholly inside the accepted prefix were delivered. The line the failure cut (or
      // that never started) is lost; lines behind it keep their own single attempt.
      let consumed = 0;
      for (const entry of batch) {
        if (entry.size > accepted) {
          if (failed) {
            droppedLines++;
            bufferedBytes -= entry.size;
            entry.text = "";
            consumed++;
          }
          break;
        }
        accepted -= entry.size;
        bufferedBytes -= entry.size;
        entry.text = "";
        consumed++;
      }
      head += consumed;
      if (head === queue.length) {
        queue.length = 0;
        head = 0;
      } else if (head >= 1024 && head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
      }

      if (!failed && droppedLines > reported) {
        const through = droppedLines;
        const notice = {
          time: new Date().toISOString(),
          level: "WARN",
          message: "supervisor log lines dropped",
          droppedLines: through - reported,
        };
        if (await attempt(Buffer.from(`${JSON.stringify(notice)}\n`))) reported = through;
      }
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
    queue.push({ text: line, size });
    running ??= drain();
  };
  const enqueue = within(limit);
  // Same FIFO, not priority writes. Only the exiting fiber (and its report children) may
  // consume this headroom; a sibling logging requests cannot crowd out the final diagnosis.
  const terminal = within(limit + exitReserve);
  const inspect = (): LogStats => ({ bufferedBytes, droppedLines, lastWriteError });
  return {
    enqueue,
    terminal,
    exitLogs: Effect.provideService(Logger.CurrentLoggers, new Set([jsonLines(terminal)])),
    layer: Logger.layer([jsonLines(enqueue)]),
    inspectionLayer: Layer.succeed(LogInspection, inspect),
    inspect,
    /** Call after the final producer. A pending OS write can't be cancelled; the caller owns exit. */
    flush: () => running ?? Promise.resolve(),
  };
}

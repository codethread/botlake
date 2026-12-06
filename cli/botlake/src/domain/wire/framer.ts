import * as Data from "effect/Data";

/** A client request line, newline included, must fit in this many bytes. */
export const requestLineLimit = 4 * 1024 * 1024;
/** A lake's control-reply line. */
export const lakeReplyLineLimit = 1024 * 1024;
/** One frame of an invocation response. */
export const invokeFrameLimit = 16 * 1024 * 1024;

/** A line reached the framer's limit before its newline. The stream cannot continue. */
export class LineTooLong extends Data.TaggedError("LineTooLong")<{ readonly limit: number }> {
  override get message(): string {
    return `line exceeds ${this.limit} bytes`;
  }
}

const LF = 0x0a;
const CR = 0x0d;

/** Lines completed by one call, then the failure that stopped the stream, if any. */
export interface Framed {
  readonly lines: readonly Uint8Array[];
  readonly error: LineTooLong | undefined;
}

export interface LineFramer {
  readonly limit: number;
  /** Bytes held for an unfinished line; always below `limit`. */
  readonly buffered: number;
  /** Returns every line the chunk completes. */
  push(chunk: Uint8Array): Framed;
  /** Ends the input; remaining bytes form one final line without a newline. */
  end(): Framed;
}

/**
 * Splits a byte stream into lines as Go's `bufio.Scanner` does with `ScanLines` and
 * `Buffer(_, limit)`: a line ends at LF and loses one trailing CR, and the line plus its LF must
 * fit in `limit` bytes. Lines before an overlong one are still returned; after it every call
 * fails. Returned lines may share memory with the pushed chunk, so consume them before reusing
 * it; unfinished bytes are copied.
 *
 * Go can accept a final unterminated line of exactly `limit` bytes when its reader returns the
 * last bytes together with end of input. That depends on read sizes, so here the cap is always
 * `limit - 1` bytes before the LF. Supervisor peers end every line with LF.
 */
export function lineFramer(limit: number): LineFramer {
  let pending: Uint8Array[] = [];
  let buffered = 0;
  let error: LineTooLong | undefined;

  const take = (tail: Uint8Array): Uint8Array => {
    if (pending.length === 0) return dropCR(tail);
    const line = new Uint8Array(buffered + tail.length);
    let offset = 0;
    for (const part of [...pending, tail]) {
      line.set(part, offset);
      offset += part.length;
    }
    pending = [];
    buffered = 0;
    return dropCR(line);
  };
  const fail = (lines: readonly Uint8Array[]): Framed => {
    error ??= new LineTooLong({ limit });
    pending = [];
    buffered = 0;
    return { lines, error };
  };

  return {
    limit,
    get buffered() {
      return buffered;
    },
    push(chunk) {
      if (error !== undefined) return fail([]);
      const lines: Uint8Array[] = [];
      for (let from = 0; from < chunk.length;) {
        const newline = chunk.indexOf(LF, from);
        const end = newline === -1 ? chunk.length : newline;
        if (buffered + end - from >= limit) return fail(lines);
        if (newline === -1) {
          // A Buffer's slice() is a view; copy so the caller may reuse the chunk.
          pending.push(new Uint8Array(chunk.subarray(from)));
          buffered += chunk.length - from;
          break;
        }
        lines.push(take(chunk.subarray(from, newline)));
        from = newline + 1;
      }
      return { lines, error };
    },
    end() {
      if (error !== undefined) return fail([]);
      return { lines: buffered === 0 ? [] : [take(new Uint8Array())], error };
    },
  };
}

function dropCR(line: Uint8Array): Uint8Array {
  return line.at(-1) === CR ? line.subarray(0, -1) : line;
}

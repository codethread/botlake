import { closeSync } from "node:fs";
import { setImmediate } from "node:timers/promises";

import { Cause, Effect, Stream } from "effect";

import { IoError } from "./io.ts";
import { loadNative } from "./native.ts";

const limit = 1024 * 1024;
const headLimit = 256 * 1024;
const markerSpace = 80;
type PipeReader = {
  read(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
  cancel(): Promise<void>;
};

export function openInstallOutput() {
  const { readFd, writeFd } = loadNative().openCapturePipe();
  let reader: PipeReader;
  try {
    // Bun's file stream polls the nonblocking read end and borrows, rather than closes, the fd.
    reader = Bun.file(readFd).stream().getReader();
  } catch (error) {
    try {
      closeSync(writeFd);
    } finally {
      closeSync(readFd);
    }
    throw error;
  }
  let writeOpen = true;
  const closeWriter = () => {
    if (!writeOpen) return;
    writeOpen = false;
    closeSync(writeFd);
  };
  let reading = true;
  const output = Effect.runPromise(Effect.result(readOutput(reader))).finally(() => {
    reading = false;
  });
  let cancelled: Promise<void> | undefined;
  const stopReading = async () => {
    if (reading) cancelled ??= reader.cancel();
    await cancelled;
    await output;
  };
  return {
    writeFd,
    output,
    closeWriter,
    stopReading,
    close: async () => {
      try {
        closeWriter();
      } finally {
        try {
          await stopReading();
        } finally {
          closeSync(readFd);
        }
      }
    },
  };
}

const readOutput = Effect.fn("install.capture")(function* (reader: PipeReader) {
  const bytes = Buffer.allocUnsafe(limit);
  const head = bytes.subarray(0, headLimit);
  const tail = bytes.subarray(headLimit);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const encoder = new TextEncoder();
  let size = 0;
  let end = 0;
  let sinceYield = 0;
  // Normalize invalid UTF-8 before counting, so even binary output can't expand past the cap
  // when encoded for the wire. Streaming decode preserves characters split by kernel reads.
  const append = (chunk: Uint8Array) => {
    const prefix = Math.min(chunk.length, Math.max(0, head.length - size));
    if (prefix > 0) head.set(chunk.subarray(0, prefix), size);
    size += chunk.length;
    const suffix = chunk.subarray(Math.max(prefix, chunk.length - tail.length));
    const first = Math.min(suffix.length, tail.length - end);
    tail.set(suffix.subarray(0, first), end);
    tail.set(suffix.subarray(first));
    end = (end + suffix.length) % tail.length;
  };
  // Cancel the Bun reader rather than interrupting a Stream.fromReadableStream consumer:
  // an already-fulfilled read still belongs in the partial diagnostic at the cutoff.
  const read = Effect.tryPromise({
    try: () => reader.read(),
    catch: (error) => new IoError(error),
  }).pipe(Effect.flatMap((chunk) => (chunk.done ? Cause.done() : Effect.succeed(chunk.value))));
  yield* Stream.runForEach(Stream.fromEffectRepeat(read), (chunk) =>
    Effect.suspend(() => {
      append(encoder.encode(decoder.decode(chunk, { stream: true })));
      sinceYield += chunk.length;
      if (sinceYield < limit) return Effect.void;
      // Keep serving timers and other requests even when the writer never goes quiet.
      sinceYield = 0;
      return Effect.promise(() => setImmediate());
    }),
  );
  append(encoder.encode(decoder.decode()));
  if (size <= limit) return bytes.toString("utf8", 0, size);

  const prefix = new TextDecoder("utf-8", { ignoreBOM: true }).decode(head, { stream: true });
  let kept = tail.length - markerSpace;
  let start = (end + tail.length - kept) % tail.length;
  // A suffix can start inside a code point. Skip its remaining continuation bytes.
  while ((tail.readUInt8(start) & 0xc0) === 0x80) {
    start = (start + 1) % tail.length;
    kept--;
  }
  const suffix =
    start < end
      ? tail.toString("utf8", start, end)
      : decoder.decode(tail.subarray(start), { stream: true }) +
        decoder.decode(tail.subarray(0, end));
  const omitted = size - Buffer.byteLength(prefix) - kept;
  return `${prefix}\n[botlake: install output truncated; omitted ${omitted} bytes]\n${suffix}`;
});

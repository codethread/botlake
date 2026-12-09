import { expect, test } from "bun:test";

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { io } from "../src/adapters/io.ts";
import { jsonLines, stderrLogging, WriteFailure } from "../src/adapters/stderr-logging.ts";
import { withLogContext } from "../src/application/logging.ts";

class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {}

test("logs are one JSON object per line carrying the correlation fields and cause", async () => {
  const lines: string[] = [];
  const failure = new Refused({ message: "not yet" });
  await Effect.runPromise(
    Effect.fail(failure).pipe(
      Effect.tapCause((cause) => Effect.logError("relay failed", cause)),
      withLogContext({ member: "/w", generation: "2", request_id: "r", invocation_id: "i" }),
      Effect.ignore,
      Effect.provide(
        Logger.layer([
          jsonLines((line) => {
            lines.push(line);
          }),
        ]),
      ),
    ),
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]?.endsWith("}\n")).toBe(true);
  const entry: unknown = JSON.parse(lines[0] ?? "");
  expect(entry).toMatchObject({
    level: "ERROR",
    message: "relay failed",
    member: "/w",
    generation: "2",
    request_id: "r",
    invocation_id: "i",
  });
  expect(lines[0]).toContain("Refused: not yet");
});

test("logging a tagged I/O failure keeps the underlying OS diagnostics", async () => {
  const lines: string[] = [];
  const error = Object.assign(new Error("broken pipe"), { code: "EPIPE", errno: -32 });
  await Effect.runPromise(
    io(() => {
      throw error;
    }).pipe(
      Effect.catch((failure) => Effect.logWarning("lake drain write failed", failure)),
      Effect.provide(Logger.layer([jsonLines((line) => void lines.push(line))])),
    ),
  );
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "") as unknown).toMatchObject({
    message: ["lake drain write failed", { code: "EPIPE", errno: -32 }],
  });
});

test("write failures are counted once per source line; recovery reports only unreported loss", async () => {
  const output: string[] = [];
  let broken = true;
  const sink = stderrLogging(async (bytes) => {
    if (broken) throw new Error("closed pipe");
    output.push(bytes.toString());
  });
  sink.enqueue("first\n");
  sink.enqueue("second\n");
  await sink.flush();
  expect(sink.inspect()).toEqual({
    bufferedBytes: 0,
    droppedLines: 2,
    lastWriteError: "Error: closed pipe",
  });
  broken = false;
  sink.enqueue("third\n");
  sink.enqueue("fourth\n");
  await sink.flush();
  expect(output).toHaveLength(3);
  expect(output[0]).toBe("third\n");
  expect(output[1]).toContain('"droppedLines":2');
  expect(output[2]).toBe("fourth\n");
  expect(sink.inspect().droppedLines).toBe(2);
});

test("the byte budget includes the in-flight line; surviving lines keep their order", async () => {
  const held = Promise.withResolvers<void>();
  const output: string[] = [];
  const sink = stderrLogging(async (bytes) => {
    await held.promise;
    output.push(bytes.toString());
  }, 5);
  sink.enqueue("π\n");
  sink.enqueue("x\n");
  sink.enqueue("y\n");
  expect(sink.inspect()).toEqual({ bufferedBytes: 5, droppedLines: 1, lastWriteError: null });
  held.resolve();
  await sink.flush();
  expect(output).toHaveLength(3);
  expect(output[0]).toBe("π\n");
  expect(output[1]).toContain('"droppedLines":1');
  expect(output[2]).toBe("x\n");
  expect(sink.inspect().bufferedBytes).toBe(0);
});

test("only exit diagnostics can use the FIFO reserve, without jumping the backlog", async () => {
  const held = Promise.withResolvers<void>();
  const output: string[] = [];
  const sink = stderrLogging(
    async (bytes) => {
      await held.promise;
      output.push(bytes.toString());
    },
    5,
    3,
  );
  sink.enqueue("full\n");
  sink.enqueue("x\n");
  sink.terminal("ok\n");
  sink.terminal("over\n");
  expect(sink.inspect()).toMatchObject({ bufferedBytes: 8, droppedLines: 2 });
  held.resolve();
  await sink.flush();
  expect(output).toHaveLength(3);
  expect(output[0]).toBe("full\n");
  expect(output[1]).toContain('"droppedLines":2');
  expect(output[2]).toBe("ok\n");
});

test("lines queued behind an in-flight write go out as one batch, in order, without waiting", async () => {
  const held = Promise.withResolvers<void>();
  const writes: string[] = [];
  const sink = stderrLogging(async (bytes) => {
    if (writes.length === 0) await held.promise;
    writes.push(bytes.toString());
  });
  sink.enqueue("a\n");
  expect(sink.inspect().bufferedBytes).toBe(2);
  sink.enqueue("b\n");
  sink.enqueue("c\n");
  sink.enqueue("d\n");
  held.resolve();
  await sink.flush();
  expect(writes).toEqual(["a\n", "b\nc\nd\n"]);
  expect(sink.inspect()).toEqual({ bufferedBytes: 0, droppedLines: 0, lastWriteError: null });
});

test("a batch stays bounded but always carries its first line", async () => {
  const held = Promise.withResolvers<void>();
  const sizes: number[] = [];
  const sink = stderrLogging(async (bytes) => {
    if (sizes.length === 0) await held.promise;
    sizes.push(bytes.length);
  }, 1024 * 1024);
  const line = `${"x".repeat(31 * 1024)}\n`;
  sink.enqueue("first\n");
  for (let i = 0; i < 4; i++) sink.enqueue(line);
  sink.enqueue(`${"y".repeat(100 * 1024)}\n`);
  held.resolve();
  await sink.flush();
  expect(sizes).toEqual([6, line.length * 2, line.length * 2, 100 * 1024 + 1]);
  expect(sink.inspect().bufferedBytes).toBe(0);
});

test("a partial write loses only the cut line; whole lines behind it keep their own attempt", async () => {
  const held = Promise.withResolvers<void>();
  const writes: string[] = [];
  const sink = stderrLogging(async (bytes) => {
    writes.push(bytes.toString());
    if (writes.length === 1) return held.promise;
    // The second write accepts "b1\nb2" ("b2" cut mid-line), then the descriptor is full.
    if (writes.length === 2) throw new WriteFailure(5, new Error("EAGAIN"));
  });
  sink.enqueue("a\n");
  for (const line of ["b1\n", "b2\n", "b3\n", "b4\n"]) sink.enqueue(line);
  held.resolve();
  await sink.flush();
  // b1 delivered, b2 lost; b3 and b4 are retried one at a time, the drop reported in between.
  expect(writes[1]).toBe("b1\nb2\nb3\nb4\n");
  expect(writes[2]).toBe("b3\n");
  expect(writes[3]).toContain('"droppedLines":1');
  expect(writes[4]).toBe("b4\n");
  expect(sink.inspect()).toEqual({
    bufferedBytes: 0,
    droppedLines: 1,
    lastWriteError: "Error: EAGAIN",
  });
});

test("a failure with no accepted prefix loses exactly one line per attempt, never the whole batch", async () => {
  const held = Promise.withResolvers<void>();
  let calls = 0;
  const sink = stderrLogging(async (bytes) => {
    calls++;
    if (calls === 1) return held.promise;
    if (bytes.toString().startsWith("b")) throw new Error("EPIPE");
  });
  for (const line of ["a\n", "b\n", "c\n"]) sink.enqueue(line);
  held.resolve();
  await sink.flush();
  expect(sink.inspect()).toMatchObject({ droppedLines: 1, lastWriteError: "Error: EPIPE" });
  // a, [b c] fails, c, notice
  expect(calls).toBe(4);
});

test("a persistently broken sink is written once per line after the first failed batch", async () => {
  const held = Promise.withResolvers<void>();
  const sizes: number[] = [];
  const sink = stderrLogging(async (bytes) => {
    sizes.push(bytes.length);
    if (sizes.length === 1) return held.promise;
    throw new Error("EPIPE");
  });
  const line = `${"x".repeat(99)}\n`;
  for (let i = 0; i < 100; i++) sink.enqueue(line);
  held.resolve();
  await sink.flush();
  expect(sizes.slice(1).filter((size) => size > line.length)).toHaveLength(1);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(2 * 100 * line.length);
  expect(sink.inspect()).toMatchObject({ bufferedBytes: 0, droppedLines: 99 });
});

test("a file batch reports drops after the batch; a cut notice retains its OS error", async () => {
  const first = Promise.withResolvers<void>();
  const batch = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const writes: string[] = [];
  const sink = stderrLogging(async (bytes) => {
    writes.push(bytes.toString());
    if (writes.length === 1) await first.promise;
    if (writes.length === 2) {
      started.resolve();
      await batch.promise;
    }
    if (writes.length === 3) throw new WriteFailure(1, new Error("ENOSPC"));
  }, 6);
  for (const line of ["a\n", "b\n", "c\n"]) sink.enqueue(line);
  first.resolve();
  await started.promise;
  sink.enqueue("full\n");
  batch.resolve();
  await sink.flush();
  expect(writes.slice(0, 2)).toEqual(["a\n", "b\nc\n"]);
  expect(writes[2]).toContain('"droppedLines":1');
  expect(sink.inspect()).toEqual({
    bufferedBytes: 0,
    droppedLines: 1,
    lastWriteError: "Error: ENOSPC",
  });
  sink.enqueue("x\n");
  await sink.flush();
  expect(writes[4]).toContain('"droppedLines":1');
});

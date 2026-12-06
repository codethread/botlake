import { expect, test } from "bun:test";

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { stderrLogging } from "../src/adapters/stderr-logging.ts";
import { jsonLines, withLogContext } from "../src/application/logging.ts";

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

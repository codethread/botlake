import { describe, expect, test } from "bun:test";

import {
  invokeFrameLimit,
  lakeReplyLineLimit,
  lineFramer,
  requestLineLimit,
} from "../../src/domain/wire/framer.ts";
import { bytes, random, text } from "./support.ts";

/** Feeds `chunks` then ends the input; the lines, or "too long" once the limit is hit. */
function frame(limit: number, chunks: readonly Uint8Array[]): string[] | "too long" {
  const framer = lineFramer(limit);
  const lines: string[] = [];
  for (const framed of [...chunks.map((part) => framer.push(part)), framer.end()]) {
    if (framed.error !== undefined) return "too long";
    lines.push(...framed.lines.map((line) => text(line)));
  }
  return lines;
}

/** Reference implementation over the whole input at once: split at LF, drop one CR, keep a final line. */
function reference(input: string): string[] {
  const lines = input.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

describe("lineFramer", () => {
  test.each([
    ["request", requestLineLimit, 16 << 20],
    ["lake reply", lakeReplyLineLimit, 1 << 20],
    ["invocation frame", invokeFrameLimit, 16 << 20],
  ] as const)("%s fits exactly, and not one byte more", (_name, limit, expected) => {
    expect(limit).toBe(expected);
    const input = new Uint8Array(limit + 1).fill(0x20);
    // A JSON value followed by padding and CRLF.
    input[0] = 0x30;
    input[limit - 2] = 0x0d;
    input[limit - 1] = 0x0a;
    const split = limit >> 1;
    const framer = lineFramer(limit);
    expect(framer.push(input.subarray(0, split)).error).toBeUndefined();
    const boundary = framer.push(input.subarray(split, limit));
    expect(boundary.error).toBeUndefined();
    expect(boundary.lines[0]?.byteLength).toBe(limit - 2);
    input[limit - 1] = 0x0d;
    input[limit] = 0x0a;
    expect(lineFramer(limit).push(input).error?.limit).toBe(limit);
  });

  test("splits at LF, drops one CR and keeps a final line without newline", () => {
    expect(frame(64, [bytes("a\r\nb\n\nc\r\r\n\rd\re")])).toEqual(["a", "b", "", "c\r", "\rd\re"]);
    expect(frame(64, [bytes("a\n")])).toEqual(["a"]);
    expect(frame(64, [bytes("a\r")])).toEqual(["a"]);
    expect(frame(64, [bytes("\r")])).toEqual([""]);
    expect(frame(64, [])).toEqual([]);
  });

  test("matches the reference however the input is chunked, splitting multibyte characters too", () => {
    const next = random(3);
    const pieces = ["a", "é", "😀", "\r", "\n", "\r\n", " ", '{"k":1}', "ﬀ"];
    for (let round = 0; round < 2000; round += 1) {
      const input = Array.from(
        { length: Math.floor(next() * 30) },
        () => pieces[Math.floor(next() * pieces.length)],
      ).join("");
      const encoded = bytes(input);
      const chunks: Uint8Array[] = [];
      for (let at = 0; at < encoded.length;) {
        const size = 1 + Math.floor(next() * 7);
        chunks.push(encoded.slice(at, at + size));
        at += size;
      }
      expect(frame(1024, chunks)).toEqual(reference(input));
    }
  });

  test("accepts a line whose LF is the limit's last byte and refuses one byte more", () => {
    const limit = 16;
    expect(frame(limit, [bytes(`${"x".repeat(limit - 1)}\n`)])).toEqual(["x".repeat(limit - 1)]);
    expect(frame(limit, [bytes(`${"x".repeat(limit)}\n`)])).toBe("too long");
    // CR counts towards the line.
    expect(frame(limit, [bytes(`${"x".repeat(limit - 1)}\r\n`)])).toBe("too long");
    expect(frame(limit, [bytes("x".repeat(limit - 1))])).toEqual(["x".repeat(limit - 1)]);
    expect(frame(limit, [bytes("x".repeat(limit))])).toBe("too long");
    // Byte by byte, the limit applies to the pending line as a whole.
    expect(
      frame(
        limit,
        Array.from(bytes(`${"x".repeat(limit - 1)}\n`), (byte) => new Uint8Array([byte])),
      ),
    ).toEqual(["x".repeat(limit - 1)]);
    expect(
      frame(
        limit,
        Array.from(bytes("x".repeat(limit)), (byte) => new Uint8Array([byte])),
      ),
    ).toBe("too long");
  });

  test("reports an overlong line before its newline arrives and stays failed", () => {
    const framer = lineFramer(8);
    expect(framer.push(bytes("ok\n1234"))).toEqual({ lines: [bytes("ok")], error: undefined });
    expect(framer.buffered).toBe(4);
    const failed = framer.push(bytes("5678"));
    expect([failed.lines, failed.error?.message]).toEqual([[], "line exceeds 8 bytes"]);
    expect(framer.push(bytes("\n")).error).toBe(failed.error);
    expect(framer.end().error).toBe(failed.error);
  });

  test("returns the lines completed before an overlong one in the same chunk", () => {
    const framed = lineFramer(8).push(bytes("ok\nfine\n12345678"));
    expect(framed.lines.map((line) => text(line))).toEqual(["ok", "fine"]);
    expect(framed.error).toBeDefined();
  });

  test("copies an unfinished line, so the caller may reuse its chunk", () => {
    const framer = lineFramer(64);
    const chunk = Buffer.from("abc");
    framer.push(chunk);
    chunk.write("xyz");
    expect(framer.push(bytes("\n")).lines.map((line) => text(line))).toEqual(["abc"]);
  });
});

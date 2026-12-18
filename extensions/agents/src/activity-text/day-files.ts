import { Database, SQLiteError, constants } from "bun:sqlite";
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

import type {
  TextBody,
  TextChunk,
  TextPreview,
  TextRead,
  TextRef,
  TextStatus,
  TextWrite,
} from "./index.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const literalSpecial = { disallowedSpecial: new Set<string>() };
const previewLimit = 2048;
const sidecars = ["-wal", "-shm", "-journal"] as const;
const daySchema = `
  CREATE TABLE activity_text (
    sequence INTEGER NOT NULL,
    part TEXT NOT NULL CHECK (part IN ('whole', 'head', 'tail')),
    binding TEXT NOT NULL,
    codec TEXT NOT NULL CHECK (codec IN ('raw', 'zstd')),
    raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
    data BLOB NOT NULL,
    excerpt_tokens INTEGER NOT NULL CHECK (excerpt_tokens >= 0),
    omitted_bytes INTEGER NOT NULL CHECK (omitted_bytes >= 0),
    PRIMARY KEY (sequence, part)
  ) STRICT, WITHOUT ROWID;
`;

interface PartRow {
  part: "whole" | "head" | "tail";
  codec: string;
  rawBytes: number;
  data: Uint8Array;
  excerptTokens: number;
  omittedBytes: number;
}

interface RetainedText {
  first: PartRow;
  tail: PartRow | undefined;
  excerptTokens: number;
  storedBytes: number;
  omittedBytes: number;
}

class DayStorageError extends Error {}

export function openDayFiles(root: string) {
  return { write, read, preview, chunk, erase, removeDay, status };

  function write(ref: TextRef, body: TextBody, excerpt: string): TextWrite {
    return storage({ state: "unavailable" } as const, () => {
      const path = referencePath(ref);
      if (fileSize(path) === null) {
        mkdirSync(root, { recursive: true });
        initializeDay(path);
      }
      return usingDatabase(new Database(path, { readwrite: true, strict: true }), (db) => {
        const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
        if (mode?.journal_mode !== "wal")
          throw new DayStorageError("Activity day requires WAL mode");
        return db
          .transaction(() => {
            const previous = lookup(db, ref);
            if (previous !== null) {
              return {
                state: "stored",
                excerptTokens: previous.excerptTokens,
                storedBytes: previous.storedBytes,
              } as const;
            }
            const omittedBytes = body.kind === "split" ? body.omittedBytes : 0;
            if (!Number.isSafeInteger(omittedBytes) || omittedBytes < 0)
              throw new DayStorageError("Invalid Activity omission size");
            const excerptTokens = countTokens(excerpt, literalSpecial);
            const insert = db.query(`
            INSERT INTO activity_text
              (sequence, part, binding, codec, raw_bytes, data, excerpt_tokens, omitted_bytes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `);
            const put = (part: PartRow["part"], text: string) => {
              const bytes = encode(text);
              const compressed = Bun.zstdCompressSync(bytes);
              const useZstd = compressed.byteLength < bytes.byteLength;
              const data = useZstd ? compressed : bytes;
              insert.run(
                ref.sequence,
                part,
                ref.binding,
                useZstd ? "zstd" : "raw",
                bytes.byteLength,
                data,
                excerptTokens,
                omittedBytes,
              );
              return data.byteLength;
            };
            db.run("DELETE FROM activity_text WHERE sequence = ?", [ref.sequence]);
            const storedBytes =
              body.kind === "whole"
                ? put("whole", body.value)
                : put("head", body.head) + put("tail", body.tail);
            return { state: "stored", excerptTokens, storedBytes } as const;
          })
          .immediate();
      });
    });
  }

  function read(ref: TextRef): TextRead {
    return readEntry(ref, (entry) => ({
      state: "stored" as const,
      body:
        entry.tail === undefined
          ? { kind: "whole", value: decode(entry.first) }
          : {
              kind: "split",
              head: decode(entry.first),
              tail: decode(entry.tail),
              omittedBytes: entry.omittedBytes,
            },
      excerptTokens: entry.excerptTokens,
      storedBytes: entry.storedBytes,
    }));
  }

  function preview(ref: TextRef, keep: "head" | "tail"): TextPreview {
    return readEntry(ref, (entry) => ({
      state: "stored" as const,
      summary: previewPart(keep === "head" ? entry.first : (entry.tail ?? entry.first), keep),
      excerptTokens: entry.excerptTokens,
    }));
  }

  function chunk(ref: TextRef, offset: number, maxBytes: number): TextChunk {
    if (!Number.isSafeInteger(offset) || offset < 0)
      return invalidOffset("Offset must be a nonnegative integer");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      return invalidOffset("Byte budget must be a nonnegative integer");
    return readEntry(ref, (entry) => chunkEntry(entry, offset, maxBytes));
  }

  function erase(ref: TextRef): { erased: boolean } {
    return storage({ erased: false }, () => {
      const path = referencePath(ref);
      if (fileSize(path) === null) return { erased: true };
      return usingDatabase(new Database(path, { readwrite: true, strict: true }), (db) => {
        db.run("DELETE FROM activity_text WHERE sequence = ? AND binding = ?", [
          ref.sequence,
          ref.binding,
        ]);
        return { erased: true };
      });
    });
  }

  function removeDay(day: string): { removed: boolean } {
    return storage({ removed: false }, () => {
      const path = dayPath(day);
      unlinkDayFiles(path);
      unlinkDayFiles(`${path}.initializing`);
      return { removed: true };
    });
  }

  function status(): TextStatus {
    return storage({ available: false, days: [] }, () => {
      let names: string[];
      try {
        names = readdirSync(root);
      } catch (error) {
        if (hasCode(error, "ENOENT")) return { available: true, days: [] };
        throw error;
      }
      const days = names.toSorted().flatMap((name) => {
        const day = name.slice(0, -3);
        if (!name.endsWith(".db") || !isDay(day)) return [];
        const path = join(root, name);
        const bytes = fileSize(path);
        if (bytes === null) return [];
        return [
          {
            day,
            bytes:
              bytes + sidecars.reduce((sum, suffix) => sum + (fileSize(path + suffix) ?? 0), 0),
          },
        ];
      });
      return { available: true, days };
    });
  }

  function dayPath(day: string): string {
    if (!isDay(day)) throw new DayStorageError("Invalid Activity UTC day");
    return join(root, `${day}.db`);
  }

  function referencePath({ sequence, binding, day }: TextRef): string {
    if (!Number.isSafeInteger(sequence) || sequence <= 0 || binding.length === 0)
      throw new DayStorageError("Invalid Activity text reference");
    return dayPath(day);
  }

  function readEntry<A>(
    ref: TextRef,
    use: (entry: RetainedText) => A,
  ): A | { state: "missing" | "unavailable" } {
    return storage({ state: "unavailable" } as const, () => {
      const path = referencePath(ref);
      if (fileSize(path) === null) return { state: "missing" } as const;
      const filename = pathToFileURL(path);
      // Default SQLite read-only opens can still create WAL/SHM files. A clean day
      // needs no WAL recovery. For a committed WAL left by worker loss, use SQLite's
      // in-memory WAL index without filesystem locks: only this worker owns the day.
      const walBytes = fileSize(`${path}-wal`) ?? 0;
      if (walBytes === 0) filename.searchParams.set("immutable", "1");
      else filename.searchParams.set("vfs", "unix-none");
      const db = new Database(
        filename.href,
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      );
      return usingDatabase(db, () => {
        if (walBytes > 0) db.run("PRAGMA locking_mode = EXCLUSIVE");
        const entry = lookup(db, ref);
        return entry === null ? ({ state: "missing" } as const) : use(entry);
      });
    });
  }
}

export type DayFiles = ReturnType<typeof openDayFiles>;

function lookup(db: Database, ref: TextRef): RetainedText | null {
  const [first, tail, extra] = db
    .query<PartRow, [number, string]>(`
    SELECT part, codec, raw_bytes AS rawBytes, data,
      excerpt_tokens AS excerptTokens, omitted_bytes AS omittedBytes
    FROM activity_text
    WHERE sequence = ? AND binding = ?
    ORDER BY part
  `)
    .all(ref.sequence, ref.binding);
  if (first === undefined) return null;
  if (
    extra !== undefined ||
    !validPart(first) ||
    (first.part === "whole"
      ? tail !== undefined || first.omittedBytes !== 0
      : first.part !== "head" ||
        tail === undefined ||
        !validPart(tail) ||
        tail.part !== "tail" ||
        tail.omittedBytes !== first.omittedBytes ||
        tail.excerptTokens !== first.excerptTokens)
  )
    throw new DayStorageError("Invalid Activity text parts");
  return {
    first,
    tail,
    excerptTokens: first.excerptTokens,
    storedBytes: first.data.byteLength + (tail?.data.byteLength ?? 0),
    omittedBytes: first.omittedBytes,
  };
}

function validPart(row: PartRow): boolean {
  return (
    row.data instanceof Uint8Array &&
    Number.isSafeInteger(row.rawBytes) &&
    row.rawBytes >= 0 &&
    Number.isSafeInteger(row.omittedBytes) &&
    row.omittedBytes >= 0 &&
    Number.isSafeInteger(row.excerptTokens) &&
    row.excerptTokens >= 0 &&
    (row.codec === "raw"
      ? row.data.byteLength === row.rawBytes
      : row.codec === "zstd" && row.data.byteLength < row.rawBytes)
  );
}

function previewPart(row: PartRow, keep: "head" | "tail"): string {
  const bytes = unpack(row);
  // UTF-8 needs at most three bytes per UTF-16 unit. Decode only enough for
  // the preview, undoing a partial code point at both representations' cuts.
  const byteLimit = previewLimit * 3;
  let start = 0;
  let end = bytes.byteLength;
  if (bytes.byteLength > byteLimit) {
    if (keep === "head") {
      end = byteLimit;
      while (isContinuation(bytes[end])) end--;
    } else {
      start = bytes.byteLength - byteLimit;
      while (isContinuation(bytes[start])) start++;
    }
  }
  const text = decodeUtf8(bytes.subarray(start, end));
  const clip = keep === "head" ? text.slice(0, previewLimit) : text.slice(-previewLimit);
  return clip.isWellFormed() ? clip : keep === "head" ? clip.slice(0, -1) : clip.slice(1);
}

function chunkEntry(entry: RetainedText, offset: number, maxBytes: number): TextChunk {
  const total = entry.first.rawBytes + (entry.tail?.rawBytes ?? 0);
  if (offset > total) return invalidOffset("Offset is beyond the retained text");
  const parts: Extract<TextChunk, { state: "stored" }>["body"]["parts"] = [];
  let consumed = 0;
  let partStart = 0;
  for (const row of entry.tail === undefined ? [entry.first] : [entry.first, entry.tail]) {
    const partEnd = partStart + row.rawBytes;
    if (offset < partEnd) {
      const bytes = unpack(row);
      const start = Math.max(0, offset - partStart);
      if (isContinuation(bytes[start])) return invalidOffset("Offset is inside a UTF-8 character");
      let end = Math.min(bytes.byteLength, start + maxBytes - consumed);
      while (end > start && isContinuation(bytes[end])) end--;
      if (end === start) {
        if (consumed === 0) return invalidOffset("Byte budget cannot fit the next UTF-8 character");
        break;
      }
      parts.push({ part: row.part, text: decodeUtf8(bytes.subarray(start, end)) });
      consumed += end - start;
      if (end < bytes.byteLength || consumed === maxBytes) break;
    }
    partStart = partEnd;
  }
  return {
    state: "stored",
    body: {
      parts,
      omittedBytes: entry.omittedBytes,
      nextOffset: offset + consumed < total ? offset + consumed : null,
    },
  };
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function invalidOffset(reason: string): Extract<TextChunk, { state: "invalid-offset" }> {
  return { state: "invalid-offset", reason };
}

function encode(text: string): Uint8Array {
  if (!text.isWellFormed()) throw new DayStorageError("Activity text must be valid Unicode");
  return encoder.encode(text);
}

function decode(row: PartRow): string {
  return decodeUtf8(unpack(row));
}

function unpack(row: PartRow): Uint8Array {
  if (row.codec === "raw") return row.data;
  let bytes: Uint8Array;
  try {
    bytes = Bun.zstdDecompressSync(row.data);
  } catch {
    throw new DayStorageError("Unreadable compressed Activity text");
  }
  if (bytes.byteLength !== row.rawBytes) throw new DayStorageError("Invalid Activity text length");
  return bytes;
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new DayStorageError("Unreadable UTF-8 Activity text");
  }
}

function initializeDay(path: string): void {
  const staged = `${path}.initializing`;
  // Publish only a complete schema. An exit before rename leaves no day, and
  // an exit after rename leaves a valid empty day until the entry commits.
  unlinkDayFiles(staged);
  // A manually deleted main file must not adopt the previous file's journal.
  for (const suffix of sidecars) unlinkIfPresent(path + suffix);
  usingDatabase(new Database(staged, { create: true }), (db) => {
    db.run(daySchema);
  });
  renameSync(staged, path);
}

function unlinkDayFiles(path: string): void {
  unlinkIfPresent(path);
  for (const suffix of sidecars) unlinkIfPresent(path + suffix);
}

function usingDatabase<A>(db: Database, use: (db: Database) => A): A {
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function isDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false;
  const parsed = DateTime.make(day);
  return Option.isSome(parsed) && DateTime.formatIsoDateUtc(parsed.value) === day;
}

function fileSize(path: string): number | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new DayStorageError("Not an Activity text file");
    return stat.size;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function storage<A, B>(unavailable: B, use: () => A): A | B {
  try {
    return use();
  } catch (error) {
    if (
      error instanceof DayStorageError ||
      error instanceof SQLiteError ||
      (error instanceof Error && "code" in error && "syscall" in error)
    )
      return unavailable;
    throw error;
  }
}

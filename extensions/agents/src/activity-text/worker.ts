import { Database } from "bun:sqlite";
import { Buffer } from "node:buffer";
import { parentPort, workerData } from "node:worker_threads";

import * as Scheduler from "effect/Scheduler";

import { openDayFiles, type DayFiles } from "./day-files.ts";
import type { TextRef } from "./index.ts";
import type { TextReply, TextRequest } from "./rpc.ts";

const sliceRows = 256;
const sliceBytes = 1024 * 1024;

interface Search {
  refs: readonly TextRef[];
  phrase: string;
  maxBytes: number;
  bytes: number;
  scanned: number;
  matches: number[];
  missing: number[];
  unavailable: number[];
}

if (parentPort === null || typeof workerData !== "string")
  throw new Error("Activity text entry must be launched with a root in a worker");
serve(workerData, parentPort);

function serve(root: string, port: NonNullable<typeof parentPort>): void {
  const files = openDayFiles(root);
  const dispatcher = new Scheduler.MixedScheduler().makeDispatcher();
  const searches = new Map<number, Search>();
  let scheduled = false;

  port.on("message", (message: TextRequest) => {
    run(() => {
      if (message.kind === "cancel") {
        searches.delete(message.id);
        return;
      }
      const { id, operation, args } = message;
      switch (operation) {
        case "write":
          send({ id, operation, result: files.write(...args) });
          break;
        case "read":
          send({ id, operation, result: files.read(...args) });
          break;
        case "preview":
          send({ id, operation, result: files.preview(...args) });
          break;
        case "chunk":
          send({ id, operation, result: files.chunk(...args) });
          break;
        case "erase":
          send({ id, operation, result: files.erase(...args) });
          break;
        case "removeDay":
          send({ id, operation, result: files.removeDay(...args) });
          break;
        case "status":
          send({ id, operation, result: files.status() });
          break;
        case "search": {
          const [refs, phrase, maxBytes] = args;
          searches.set(id, {
            refs,
            phrase,
            maxBytes,
            bytes: 0,
            scanned: 0,
            matches: [],
            missing: [],
            unavailable: [],
          });
          scheduleSearch();
          break;
        }
      }
    });
  });

  function send(reply: TextReply): void {
    port.postMessage(reply);
  }

  function scheduleSearch(): void {
    if (scheduled || searches.size === 0) return;
    scheduled = true;
    // One slice per event-loop turn, round-robin across admitted searches. Queued
    // writes and cancel messages can be handled before the next decompression batch.
    dispatcher.scheduleTask(() => {
      run(() => {
        scheduled = false;
        const next = searches.entries().next();
        if (next.done === true) return;
        const [id, search] = next.value;
        searches.delete(id);
        searchSlice(files, search);
        const { scanned, matches, missing, unavailable } = search;
        if (scanned === search.refs.length || search.bytes >= search.maxBytes) {
          send({ id, operation: "search", result: { scanned, matches, missing, unavailable } });
        } else {
          searches.set(id, search);
        }
        scheduleSearch();
      });
    }, 0);
  }
}

function searchSlice(files: DayFiles, search: Search): void {
  if (!Number.isSafeInteger(search.maxBytes) || search.maxBytes < 0) {
    for (const ref of search.refs) search.unavailable.push(ref.sequence);
    search.scanned = search.refs.length;
    return;
  }
  if (search.scanned === search.refs.length || search.bytes >= search.maxBytes) return;
  const index = new Database(":memory:");
  try {
    index.run(
      "CREATE VIRTUAL TABLE text_slice USING fts5(body, item UNINDEXED, sequence UNINDEXED)",
    );
    const insert = index.query("INSERT INTO text_slice (body, item, sequence) VALUES (?, ?, ?)");
    const cutoff = Math.min(search.bytes + sliceBytes, search.maxBytes);
    const slice = search.refs.slice(search.scanned, search.scanned + sliceRows);
    for (const ref of slice) {
      if (search.bytes >= cutoff) break;
      const item = search.scanned++;
      const text = files.read(ref);
      switch (text.state) {
        case "missing":
          search.missing.push(ref.sequence);
          break;
        case "unavailable":
          search.unavailable.push(ref.sequence);
          break;
        case "stored": {
          // Never join parts across an omission, even if both parts fit in the slice.
          const parts =
            text.body.kind === "whole" ? [text.body.value] : [text.body.head, text.body.tail];
          for (const part of parts) {
            insert.run(part, item, ref.sequence);
            search.bytes += Buffer.byteLength(part);
          }
          break;
        }
      }
    }
    const phrase = `"${search.phrase.replaceAll('"', '""')}"`;
    const hits = index
      .query<{ sequence: number }, [string]>(`
        SELECT sequence FROM text_slice
        WHERE text_slice MATCH ?
        GROUP BY item, sequence
        ORDER BY item
      `)
      .all(phrase);
    for (const { sequence } of hits) search.matches.push(sequence);
  } finally {
    index.close();
  }
}

function run(task: () => void): void {
  try {
    task();
  } catch {
    // Unchecked worker defects surface as worker loss, without passing body data to the host.
    throw new Error("Activity text worker failed");
  }
}

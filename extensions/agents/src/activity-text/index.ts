import { isAbsolute } from "node:path";
import { Worker } from "node:worker_threads";

import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { openTextWorker } from "./rpc.ts";

export interface TextRef {
  /** Lake-wide Activity event sequence. */
  sequence: number;
  /** The event's UTC day (YYYY-MM-DD). */
  day: string;
  /** The random binding on the event row, not an identifier derived from its text. */
  binding: string;
}

export type TextBody =
  | { kind: "whole"; value: string }
  | { kind: "split"; head: string; tail: string; omittedBytes: number };

type Missing = { state: "missing" };
type Unavailable = { state: "unavailable" };

export type TextWrite =
  | { state: "stored"; excerptTokens: number; storedBytes: number }
  | Unavailable;
export type TextRead =
  | { state: "stored"; body: TextBody; excerptTokens: number; storedBytes: number }
  | Missing
  | Unavailable;
export type TextPreview =
  | { state: "stored"; summary: string; excerptTokens: number }
  | Missing
  | Unavailable;
export type TextChunk =
  | {
      state: "stored";
      body: {
        parts: { part: "whole" | "head" | "tail"; text: string }[];
        nextOffset: number | null;
        omittedBytes: number;
      };
    }
  | Missing
  | Unavailable
  | { state: "invalid-offset"; reason: string };

interface TextSearch {
  /** Number of input references consumed, including omissions. */
  scanned: number;
  matches: readonly number[];
  missing: readonly number[];
  unavailable: readonly number[];
}

export interface TextStatus {
  available: boolean;
  /** File bytes, including that day's WAL and SHM where present. */
  days: readonly { day: string; bytes: number }[];
}

export interface TextOperations {
  write: { args: [ref: TextRef, body: TextBody, excerpt: string]; result: TextWrite };
  /** Whole retained body, for offline migration verification only. */
  read: { args: [ref: TextRef]; result: TextRead };
  preview: { args: [ref: TextRef, keep: "head" | "tail"]; result: TextPreview };
  chunk: { args: [ref: TextRef, offset: number, maxBytes: number]; result: TextChunk };
  /** True when the requested binding is confirmed absent; leaves foreign bindings alone. */
  erase: { args: [ref: TextRef]; result: { erased: boolean } };
  search: {
    args: [refs: readonly TextRef[], phrase: string, maxBytes: number];
    result: TextSearch;
  };
  /** True when the day and its sidecars are confirmed absent. */
  removeDay: { args: [day: string]; result: { removed: boolean } };
  status: { args: []; result: TextStatus };
}

export type ActivityTextStore = {
  [K in keyof TextOperations]: (
    ...args: TextOperations[K]["args"]
  ) => Effect.Effect<TextOperations[K]["result"]>;
};

export function openActivityTextStore(
  root: string,
): Effect.Effect<ActivityTextStore, never, Scope.Scope> {
  return Effect.suspend(() => {
    if (!isAbsolute(root)) return Effect.die(new Error("Activity text root must be absolute"));
    return openTextWorker(
      () => new Worker(new URL("./worker.ts", import.meta.url), { workerData: root }),
    );
  });
}

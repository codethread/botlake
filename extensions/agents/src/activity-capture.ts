import { randomUUID } from "node:crypto";

import type { NativeRegistration, RunActivityDetail } from "@botlake/native-session";

import type { Field } from "./activity-inspection.ts";
import type { TextBody } from "./activity-text/index.ts";

export const boundaries = {
  "session-start": "session-started",
  "session-end": "session-ended",
  "agent-start": "turn-started",
  "agent-end": "turn-ended",
  metadata: null,
} as const;

type BoundaryKind = NonNullable<(typeof boundaries)[keyof typeof boundaries]>;
export type ActivityEntry = { kind: BoundaryKind; turnId: string | null } | RunActivityDetail;
export type CaptureSource = Pick<NativeRegistration, "provider" | "nativeSessionId" | "capture">;

export function eventKey(
  source: CaptureSource | null,
  entry: ActivityEntry,
  position: number,
): string | null {
  if (source?.capture === undefined) return null;
  const key =
    "callId" in entry
      ? [entry.kind, entry.callId]
      : "messageId" in entry && entry.messageId !== undefined
        ? [entry.kind, entry.messageId]
        : ["envelope", source.capture.id, position];
  return JSON.stringify([source.provider, source.nativeSessionId, ...key]);
}

export function admitText(entry: ActivityEntry, legacyOutputUnreliable: boolean) {
  const field: Field | null =
    entry.kind === "tool-started"
      ? "input"
      : entry.kind === "tool-ended"
        ? entry.outcome === "completed"
          ? "output"
          : "error"
        : entry.kind === "message"
          ? "message"
          : null;
  if (field === null)
    return {
      state: "none" as const,
      reason: null,
      binding: null,
      body: null,
      field: null,
      offeredBytes: null,
      capturedBytes: 0,
      capTruncated: false,
      sourceTruncated: null,
    };
  const payload = "text" in entry ? entry.text : undefined;
  const sourceTruncated = "sourceTruncated" in entry ? (entry.sourceTruncated ?? null) : null;
  if (payload?.kind === "gap")
    return {
      state: "gap" as const,
      reason: payload.reason,
      binding: null,
      body: null,
      field,
      offeredBytes: payload.offeredBytes,
      capturedBytes: 0,
      capTruncated: false,
      sourceTruncated,
    };
  if (
    payload === undefined &&
    ((legacyOutputUnreliable && field === "output") ||
      !("summary" in entry) ||
      entry.summary === "")
  )
    return {
      state: "gap" as const,
      reason: "not-offered",
      binding: null,
      body: null,
      field,
      offeredBytes: null,
      capturedBytes: 0,
      capTruncated: false,
      sourceTruncated,
    };
  if (payload?.kind === "whole" && payload.value === "")
    return {
      state: "empty" as const,
      reason: null,
      binding: null,
      body: null,
      field,
      offeredBytes: payload.offeredBytes,
      capturedBytes: 0,
      capTruncated: false,
      sourceTruncated,
    };
  const body: TextBody =
    payload?.kind === "split"
      ? {
          kind: "split",
          head: payload.head,
          tail: payload.tail,
          omittedBytes: payload.omittedBytes,
        }
      : { kind: "whole", value: payload?.value ?? ("summary" in entry ? entry.summary : "") };
  const capturedBytes =
    payload?.capturedBytes ??
    (body.kind === "whole"
      ? Buffer.byteLength(body.value)
      : Buffer.byteLength(body.head) + Buffer.byteLength(body.tail));
  const offeredBytes =
    payload?.offeredBytes ?? ("truncated" in entry && entry.truncated ? null : capturedBytes);
  return {
    state: "pending" as const,
    reason: null,
    binding: randomUUID(),
    body,
    field,
    offeredBytes,
    capturedBytes,
    capTruncated: body.kind === "split",
    sourceTruncated,
  };
}

export function textExcerpt(body: TextBody, field: Field): string {
  const tail = field === "error";
  const source = body.kind === "whole" ? body.value : tail ? body.tail : body.head;
  return tail ? source.slice(-2048).toWellFormed() : source.slice(0, 2048).toWellFormed();
}

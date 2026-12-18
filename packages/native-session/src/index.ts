import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { adjectives, animals, uniqueNamesGenerator } from "unique-names-generator";
import { z } from "zod";

export { claudeUsage, codexUsage } from "./usage.ts";

const text = z.compile(z.string().trim().min(1));

export const providerSchema = z.compile(z.string().trim().min(1));

export const audienceSchema = z.compile(z.enum(["human", "agent", "unknown"]));
const audienceOverrideSchema = z.compile(
  z.enum(["human", "agent"], {
    error: "BL_AUDIENCE must be human or agent",
  }),
);

export const sessionSchema = z.compile(
  z.strictObject({
    provider: providerSchema,
    nativeSessionId: text,
  }),
);

export const agentMetadataSchema = z.compile(
  z.strictObject({
    agentSeat: text.nullable().optional(),
    model: text.nullable().optional(),
    thinkingLevel: text.nullable().optional(),
  }),
);

export const eventSchema = z.compile(
  z.enum(["session-start", "agent-start", "agent-end", "session-end", "metadata"]),
);

export const capabilitySchema = z.compile(
  z.enum(["activity", "tools", "messages", "usage", "model", "effort", "session-end", "parent"]),
);

const tokenCount = z.number().int().nonnegative().nullable();
export const runUsageSchema = z.compile(
  z.strictObject({
    scope: z.enum(["message", "turn", "session"]),
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    cacheReadTokens: tokenCount,
    cacheWriteTokens: tokenCount,
    totalTokens: tokenCount,
    cost: z.strictObject({ amount: z.number().nonnegative(), currency: text }).nullable(),
  }),
);

/** Maximum captured UTF-8 bytes per Activity text, not a request size limit. */
export const activityCaptureLimit = 1024 * 1024;
const activityCaptureHalf = activityCaptureLimit / 2;
const byteCount = z.int().nonnegative();
const capturedString = z
  .string()
  .refine((value) => value.isWellFormed(), "Expected well-formed Unicode");

export const activityCaptureSchema = z.compile(
  z.strictObject({
    version: z.literal(1),
    id: z.uuid().describe("Observation ID, reused when retrying the same observation"),
    observedAt: z.int().nonnegative().describe("Unix time in milliseconds"),
    lostObservations: z.int().positive().optional().describe("Earlier observations not delivered"),
  }),
);

const gap = { kind: z.literal("gap"), capturedBytes: z.literal(0) };
export const activityTextSchema = z.compile(
  z.discriminatedUnion("kind", [
    z
      .strictObject({
        kind: z.literal("whole"),
        value: capturedString.max(activityCaptureLimit),
        offeredBytes: byteCount.max(activityCaptureLimit),
        capturedBytes: byteCount.max(activityCaptureLimit),
      })
      .refine(
        ({ value, offeredBytes, capturedBytes }) =>
          offeredBytes === capturedBytes && Buffer.byteLength(value) === capturedBytes,
        "Whole text byte counts must match its UTF-8 length",
      ),
    z
      .strictObject({
        kind: z.literal("split"),
        head: capturedString.min(1).max(activityCaptureHalf),
        tail: capturedString.min(1).max(activityCaptureHalf),
        offeredBytes: z.int().gt(activityCaptureLimit),
        capturedBytes: byteCount.max(activityCaptureLimit),
        omittedBytes: z.int().positive(),
      })
      .refine(({ head, tail, offeredBytes, capturedBytes, omittedBytes }) => {
        const headBytes = Buffer.byteLength(head);
        const tailBytes = Buffer.byteLength(tail);
        return (
          headBytes <= activityCaptureHalf &&
          tailBytes <= activityCaptureHalf &&
          headBytes + tailBytes === capturedBytes &&
          offeredBytes - capturedBytes === omittedBytes
        );
      }, "Split text byte counts must match its UTF-8 parts and omission"),
    z.discriminatedUnion("reason", [
      z.strictObject({ ...gap, reason: z.literal("not-offered"), offeredBytes: z.null() }),
      z.strictObject({ ...gap, reason: z.literal("transport"), offeredBytes: z.int().positive() }),
    ]),
  ]),
);

export type ActivityCapture = z.infer<typeof activityCaptureSchema>;
export type ActivityText = z.infer<typeof activityTextSchema>;

/** Capture offered text before preview clipping. An empty string is still offered text. */
export function captureActivityText(value: string | undefined): ActivityText {
  if (value === undefined) {
    return { kind: "gap", reason: "not-offered", offeredBytes: null, capturedBytes: 0 };
  }
  const wellFormed = value.toWellFormed();
  const offeredBytes = Buffer.byteLength(wellFormed);
  if (offeredBytes <= activityCaptureLimit) {
    return { kind: "whole", value: wellFormed, offeredBytes, capturedBytes: offeredBytes };
  }

  const head = captureBoundary(wellFormed, "head");
  const tail = captureBoundary(wellFormed, "tail");
  const capturedBytes = head.bytes + tail.bytes;
  return {
    kind: "split",
    head: wellFormed.slice(0, head.index),
    tail: wellFormed.slice(tail.index),
    offeredBytes,
    capturedBytes,
    omittedBytes: offeredBytes - capturedBytes,
  };
}

// The caller supplies well-formed text over the cap, so every surrogate is part of a pair.
function captureBoundary(value: string, edge: "head" | "tail"): { index: number; bytes: number } {
  const head = edge === "head";
  let index = head ? 0 : value.length;
  let bytes = 0;
  while (bytes < activityCaptureHalf) {
    const unit = value.charAt(head ? index : index - 1);
    const pair = unit >= "\uD800" && unit <= "\uDFFF";
    const width = pair ? 4 : unit < "\u0080" ? 1 : unit < "\u0800" ? 2 : 3;
    if (bytes + width > activityCaptureHalf) break;
    const units = pair ? 2 : 1;
    index += head ? units : -units;
    bytes += width;
  }
  return { index, bytes };
}

const turn = { turnId: text.nullable().default(null) };
const activityContent = {
  summary: z.string().max(2048),
  truncated: z.boolean().default(false),
  text: activityTextSchema.optional(),
  sourceTruncated: z.boolean().optional(),
};
/** Bounded plugin observations; the native transcript remains the full record. */
export const runActivityDetailSchema = z.compile(
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("tool-started"),
      ...turn,
      callId: text,
      tool: text,
      ...activityContent,
    }),
    z.strictObject({
      kind: z.literal("tool-ended"),
      ...turn,
      callId: text,
      tool: text,
      ...activityContent,
      outcome: z.enum(["completed", "failed", "cancelled"]),
    }),
    z.strictObject({
      kind: z.literal("message"),
      ...turn,
      role: z.enum(["user", "assistant"]),
      messageId: z.string().min(1).optional(),
      ...activityContent,
    }),
    z.strictObject({ kind: z.literal("usage"), ...turn, usage: runUsageSchema }),
  ]),
);

export type RunUsage = z.infer<typeof runUsageSchema>;

export type RunActivityDetail = z.infer<typeof runActivityDetailSchema>;

/** Excerpts are deliberately bounded; the native session file remains the full record. */
export function activityExcerpt(
  value: string,
  keep: "head" | "tail" = "head",
): { summary: string; truncated: boolean } {
  return {
    summary: keep === "head" ? value.slice(0, 2048) : value.slice(-2048),
    truncated: value.length > 2048,
  };
}

export const observationSchema = z.compile(
  sessionSchema
    .extend({
      cwd: text,
      event: eventSchema.default("session-start"),
      nativeEvent: text.optional(),
      audience: audienceSchema.optional(),
      ...agentMetadataSchema.shape,
      sessionPath: text.nullable().optional(),
      parentNativeSessionId: text.optional(),
      capabilities: z.array(capabilitySchema).optional(),
      turnId: text.optional(),
      activity: z.array(runActivityDetailSchema).max(10).optional(),
      capture: activityCaptureSchema.optional(),
    })
    .superRefine(({ activity, capture, provider }, ctx) => {
      if (capture?.lostObservations !== undefined && provider !== "pi") {
        ctx.addIssue({
          code: "custom",
          path: ["capture", "lostObservations"],
          message: "Only Pi may report lost observations",
        });
      }
      activity?.forEach((detail, index) => {
        if (detail.kind === "usage") return;
        if (capture === undefined) {
          if (
            detail.text !== undefined ||
            detail.sourceTruncated !== undefined ||
            (detail.kind === "message" && detail.messageId !== undefined)
          ) {
            ctx.addIssue({
              code: "custom",
              path: ["activity", index],
              message: "Activity capture fields require a capture envelope",
            });
          }
        } else if (detail.text === undefined || detail.summary !== "") {
          ctx.addIssue({
            code: "custom",
            path: ["activity", index],
            message: "Activity capture v1 requires text and an empty summary",
          });
        }
      });
    }),
);

export const registrationSchema = z.compile(
  observationSchema
    .safeExtend({
      runId: text.optional(),
      invocation: text.optional(),
    })
    .refine((value) => (value.runId === undefined) === (value.invocation === undefined), {
      message: "runId and invocation must be supplied together",
    }),
);

export const bindingSchema = z.compile(
  z.strictObject({
    identity: text,
    nodeId: text,
    instruction: text,
    runId: text,
    external: z.boolean(),
    systemPrompt: z.string(),
  }),
);

export const activitySchema = z.compile(z.enum(["unknown", "working", "idle", "ended"]));

export type ProviderName = z.infer<typeof providerSchema>;

export type Audience = z.infer<typeof audienceSchema>;

export type NativeSession = z.infer<typeof sessionSchema>;

export type NativeEvent = z.infer<typeof eventSchema>;

export type NativeObservation = z.infer<typeof observationSchema>;

export type NativeRegistration = z.infer<typeof registrationSchema>;

export type NativeBinding = z.infer<typeof bindingSchema>;

export type Activity = z.infer<typeof activitySchema>;

// The provider/session pair is authoritative; the three-word name is for attribution.
export function sessionIdentity(session: NativeSession): string {
  return uniqueNamesGenerator({
    dictionaries: [adjectives, adjectives, animals],
    separator: "-",
    // The library treats zero as unseeded, so use a strictly positive seed.
    seed:
      createHash("sha256")
        .update(JSON.stringify([session.provider, session.nativeSessionId]))
        .digest()
        .readUInt32BE(0) + 1,
  });
}

export function identityInstruction(identity: string, shellEnvironment = false): string {
  const usage = shellEnvironment
    ? "Commands supporting identity attribution default to `BL_ACTOR` in your shell environment; explicit flags override it."
    : `Pass \`--identity ${identity}\` before the operation; this sets invocation attribution without changing assignment or subject flags.`;
  return [
    `Your Botlake identity is ${identity}.`,
    usage,
    "Identity is attribution, not process custody or task completion.",
    `Inspect it with \`bl${shellEnvironment ? "" : ` --identity ${identity}`} identity show\`.`,
  ].join(" ");
}

// Only absent fields take caller defaults; explicit null means unknown, not inherited.
export function agentMetadata(
  input: z.infer<typeof agentMetadataSchema>,
  env: Readonly<Record<string, string | undefined>>,
): z.infer<typeof agentMetadataSchema> {
  return agentMetadataSchema.parse({
    agentSeat: input.agentSeat === undefined ? env["BL_AGENT_SEAT"] : input.agentSeat,
    model: input.model === undefined ? env["BL_MODEL"] : input.model,
    thinkingLevel: input.thinkingLevel === undefined ? env["BL_EFFORT"] : input.thinkingLevel,
  });
}

/** Managed runs never inherit a caller audience override. */
export function sessionAudience(
  input: Pick<NativeRegistration, "audience" | "runId">,
  env: Readonly<Record<string, string | undefined>>,
): Audience {
  if (input.runId !== undefined) return "agent";
  if (input.audience !== undefined) return input.audience;
  const override = env["BL_AUDIENCE"];
  return override === undefined ? "unknown" : audienceOverrideSchema.parse(override);
}

export function observedActivity(event: NativeEvent, previous: Activity): Activity {
  switch (event) {
    case "session-start":
      return "unknown";
    case "agent-start":
      return "working";
    case "agent-end":
      return "idle";
    case "session-end":
      return "ended";
    case "metadata":
      return previous;
  }
}

/**
 * The lake a native session reports to: explicit `BL_WORKSPACE`, otherwise the Git common root
 * holding `.botlake/package.json`. Null outside any lake.
 */
export async function nativeWorkspace(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const explicit = env["BL_WORKSPACE"];
  if (explicit !== undefined) return realpathSync(explicit);
  const common = await new Promise<string | null>((resolve) => {
    execFile(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeout: 5000 },
      (error, stdout) => {
        resolve(error === null ? stdout.trim() : null);
      },
    );
  });
  if (common === null || basename(common) !== ".git") return null;
  const root = dirname(common);
  return existsSync(join(root, ".botlake/package.json")) ? realpathSync(root) : null;
}

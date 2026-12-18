import { randomUUID } from "node:crypto";

import {
  agentMetadata,
  captureActivityText,
  identityInstruction,
  nativeWorkspace,
  sessionIdentity,
  sessionAudience,
  type ActivityCapture,
  type ActivityText,
  type NativeBinding,
  type NativeObservation,
  type NativeRegistration,
  type RunActivityDetail,
} from "@botlake/native-session";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { NativeClient } from "./client.ts";

type TextDetail = Exclude<RunActivityDetail, { kind: "usage" }>;
type ModernText = TextDetail & { text: ActivityText };
type UsageDetail = Extract<RunActivityDetail, { kind: "usage" }>;

export interface ObservedText {
  /** The exact old preview; some visible-message events had no old row. */
  legacy: TextDetail | null;
  /** Only the offered text, independently of the legacy preview. */
  modern: ModernText;
}

export type ObservedDetail = ObservedText | UsageDetail;
type SessionMetadata = Omit<NativeObservation, "capture" | "activity">;
export type ObservedSession = SessionMetadata & { activity: ObservedDetail[] };

export interface SessionReport {
  /** Deterministic attribution for the native provider/session pair. */
  identity: string;
  /** Host-facing attribution guidance. */
  instruction: string;
  /** Project context supplied by the lake, or empty when unavailable. */
  systemPrompt: string;
  /** Outcome of attempting to register this observation. */
  tracking: "registered" | "unavailable" | "outside-workspace" | "not-reported";
  /** Persisted linkage, supplied when registration succeeds. */
  binding?: NativeBinding;
  /** User-visible tracking failure, when registration is unavailable. */
  error?: string;
}

export const stampActivity = Clock.currentTimeMillis.pipe(
  Effect.map((observedAt): ActivityCapture => ({ version: 1, id: randomUUID(), observedAt })),
);

export function observedText(
  detail: TextDetail,
  offered: string | undefined,
  {
    sourceTruncated,
    legacy = true,
  }: { sourceTruncated?: boolean | undefined; legacy?: boolean } = {},
): ObservedText {
  return {
    legacy: legacy ? detail : null,
    modern: {
      ...detail,
      summary: "",
      truncated: offered !== undefined && offered.length > 2048,
      text: captureActivityText(offered),
      ...(sourceTruncated === undefined ? {} : { sourceTruncated }),
    },
  };
}

/** One reporter per hook process or Pi extension. Only Pi keeps in-memory loss counts. */
export function createNativeReporter(
  client: NativeClient,
  env: NodeJS.ProcessEnv,
  trackPiLoss = false,
) {
  const pi = trackPiLoss
    ? { lock: Semaphore.makeUnsafe(1), losses: new Map<string, number>() }
    : null;
  return Effect.fnUntraced(function* (
    observation: ObservedSession,
    capture: ActivityCapture,
    { unmanaged, newSession }: { unmanaged: boolean; newSession: boolean },
  ) {
    const identity = sessionIdentity(observation);
    const local = { identity, instruction: identityInstruction(identity), systemPrompt: "" };
    const register = Effect.gen(function* () {
      const workspace = yield* Effect.tryPromise({
        try: () => nativeWorkspace(observation.cwd, env),
        catch: () => "workspace lookup failed" as const,
      });
      if (workspace === null) return { ...local, tracking: "outside-workspace" } as const;
      const reference = unmanaged ? undefined : env["BL_RUN_REFERENCE"];
      const parts = reference?.split(":");
      if (parts !== undefined && (parts.length !== 2 || parts.some((part) => part.length === 0)))
        return yield* Effect.fail("malformed managed run reference" as const);
      const audience = yield* Effect.try({
        try: () => sessionAudience({ ...observation, runId: parts?.[0] }, env),
        catch: () => "invalid session audience" as const,
      });
      const { activity, ...metadata } = observation;
      const route = { workspace, identity };
      const scope = JSON.stringify([workspace, observation.nativeSessionId]);
      const send = Effect.gen(function* () {
        const priorLoss = pi?.losses.get(scope) ?? 0;
        const countLoss = () => Effect.sync(() => pi?.losses.set(scope, priorLoss + 1));
        // Only a new session may start the lake; later observations respect a deliberate stop.
        const protocol = yield* client
          .prepare(workspace, newSession)
          .pipe(Effect.tapError(countLoss));
        const registration: NativeRegistration = {
          ...metadata,
          audience,
          ...(parts === undefined ? {} : { runId: parts[0], invocation: parts[1] }),
        };
        if (protocol === "legacy") {
          const preview = activity.flatMap((detail) =>
            "legacy" in detail ? (detail.legacy ?? []) : detail,
          );
          if (activity.length > 0 && preview.length === 0) return null;
          return yield* client.register(route, { ...registration, activity: preview }, "first");
        }
        const modern = {
          ...registration,
          capture: priorLoss > 0 ? { ...capture, lostObservations: priorLoss } : capture,
          activity: activity.map((detail) => ("modern" in detail ? detail.modern : detail)),
        };
        const binding = yield* client.register(route, modern, "first").pipe(
          Effect.catch(() =>
            client.register(
              route,
              {
                ...modern,
                activity: modern.activity.map((detail) => withoutBody(detail)),
              },
              "retry",
            ),
          ),
          Effect.tapError(countLoss),
        );
        pi?.losses.delete(scope);
        return binding;
      }).pipe(Effect.mapError((error) => `${error.stage} failed`));
      // Serialize through acknowledgment so overlapping callbacks cannot report the same loss.
      const binding = yield* pi === null ? send : Semaphore.withPermit(pi.lock, send);
      if (binding === null) return { ...local, tracking: "not-reported" } as const;
      return {
        ...local,
        systemPrompt: binding.systemPrompt,
        tracking: "registered",
        binding,
      } as const;
    });
    // Short-lived hooks have a 10 s host deadline, including time before registration.
    const report = trackPiLoss
      ? register
      : Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            const duration = 9400 - (now - capture.observedAt);
            const elapsed = () => Effect.fail("native registration deadline elapsed" as const);
            return duration > 0
              ? register.pipe(Effect.timeoutOrElse({ duration, orElse: elapsed }))
              : elapsed();
          }),
        );
    return yield* report.pipe(
      Effect.catch((reason) =>
        Effect.sync((): SessionReport => {
          const message = `Botlake tracking unavailable: ${reason}`;
          process.stderr.write(`${message}\n`);
          return { ...local, tracking: "unavailable", error: message };
        }),
      ),
    );
  });
}

export function sessionEnvironment(
  observation: SessionMetadata,
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const metadata = agentMetadata(observation, env);
  return {
    BL_ACTOR: sessionIdentity(observation),
    BL_AGENT_SEAT: metadata.agentSeat ?? undefined,
    BL_MODEL: metadata.model ?? undefined,
    BL_EFFORT: metadata.thinkingLevel ?? undefined,
    BL_NATIVE_SESSION_ID: observation.nativeSessionId,
    BL_NATIVE_PROVIDER: observation.provider,
  };
}

// -- Private helpers --

function withoutBody(detail: ModernText | UsageDetail): ModernText | UsageDetail {
  if (detail.kind === "usage" || detail.text.kind === "gap" || detail.text.offeredBytes === 0)
    return detail;
  return {
    ...detail,
    text: {
      kind: "gap",
      reason: "transport",
      offeredBytes: detail.text.offeredBytes,
      capturedBytes: 0,
    },
  };
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defineExtension,
  defineWake,
  isFault,
  q,
  withLegacyContext,
  type Context,
  type Json,
  type RuntimeExtension,
} from "@botlake/core";
import { configureFlags } from "@botlake/extension-flags";
import identityExtension from "@botlake/extension-identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ActivityRead } from "./activity-cli.ts";
import type { ActivityListPage } from "./activity-inspection.ts";
import { openActivityRetention } from "./activity-retention.ts";
import { openActivityTextStore } from "./activity-text/index.ts";
import { RunActivity, sweepEveryMs } from "./activity.ts";
import { registerAgent } from "./agent.ts";
import { registerAgentEvents } from "./events.ts";
import { agentAttributes, agentRunStateSchema, runActivityOptionsSchema } from "./node-model.ts";
import { Agents, type AgentOptions } from "./runs.ts";

export { agentConfigSchema, agentConfigJsonSchema } from "./catalog.ts";

export { agentFlags } from "./flags.ts";
export {
  agentAttributes,
  agentRelations,
  agentRunStateSchema,
  agentLifecycleSchema,
  agentLaunchSchema,
  agentActivityObservationSchema,
  runActivityAttributes,
  runActivityRelations,
  runActivityOptionsSchema,
} from "./node-model.ts";

export type { ActivityRead } from "./activity-cli.ts";
export type { ActivityListPage } from "./activity-inspection.ts";

export { agentsChanged } from "./events.ts";
export { agentReferenceProjections } from "./references.ts";
export { resolveAssignmentRun, type AssignmentRun } from "./assignment-run.ts";
export {
  agentLiveness,
  agentLivenessSchema,
  readAgentLiveness,
  type AgentLiveness,
} from "./liveness.ts";

export type { Seat, Alias, Condition, AgentConfig } from "./catalog.ts";

export { Agents } from "./runs.ts";

export type { AgentOptions, StartRun } from "./runs.ts";

export { brief } from "./prompt.ts";
export type { SessionContext, SystemPrompt } from "./prompt.ts";
export { resolveSessionContext } from "./session-context.ts";

export type { Audience } from "@botlake/native-session";

export { builtinProviders } from "./providers/index.ts";

export type {
  Provider,
  BuiltinProviderOptions,
  ProviderName,
  ProviderSettings,
  ProviderRun,
  LaunchPlan,
  Outcome,
} from "./providers/contract.ts";

export function agents(options: AgentOptions = {}): RuntimeExtension<Agents> {
  const candidates = Object.values(options.aliases ?? {}).flatMap((alias) =>
    Array.isArray(alias) ? alias : [alias],
  );
  const usesFlags =
    options.providers?.some((provider) => provider.flag !== undefined) === true ||
    candidates.some((candidate) => typeof candidate !== "string" && candidate.when !== undefined);

  const selected = defineExtension({
    name: "agents",
    source: import.meta.url,
    requires: {
      // Identity and Flags are legacy name-ordered registrars, not exact service bindings.
      identity: {
        name: identityExtension.name,
        activate: (ctx: Context) => identityExtension.activate(ctx),
      },
      ...(usesFlags ? { flags: configureFlags([]) } : {}),
      ...(options.references === undefined ? {} : { references: options.references }),
    },
    activate(lake) {
      return Effect.gen(function* () {
        const ctx = withLegacyContext(lake, (context) => context);
        const authority = Symbol("agents");
        const config = runActivityOptionsSchema.parse(options.activity ?? {});
        const database = ctx.graph.db.filename;
        const root =
          database === ":memory:"
            ? yield* Effect.acquireRelease(
                Effect.sync(() => mkdtempSync(join(tmpdir(), "botlake-activity-memory-"))),
                (directory) =>
                  Effect.sync(() => {
                    rmSync(directory, { recursive: true, force: true });
                  }),
              )
            : `${database}.text`;
        const store = yield* openActivityTextStore(root);
        const activity = yield* Effect.try({
          try: () => new RunActivity(ctx, authority, config, store),
          catch: (error) => {
            if (isFault(error)) return error;
            throw error;
          },
        });
        const retention = yield* openActivityRetention(
          store,
          config,
          () => ctx.clock.now(),
          activity.textLedger(),
        );
        registerAgentEvents(ctx);
        const service = new Agents(ctx, options, authority, activity, retention);
        registerQueries(ctx);
        registerAgent(ctx, service);
        ctx.resource({ start: () => service.startResource(), stop: () => service.stop() });

        const schedule = lake.write((tx) => {
          tx.wakes.schedule(sweep.name, ctx.clock.now() + sweepEveryMs, sweep, {});
        });
        lake.onWake(sweep, () => retention.sweep.pipe(Effect.andThen(schedule)));
        lake.onStart(
          Effect.gen(function* () {
            const through = activity.sequence();
            yield* lake.background("activity-capture", retention.run);
            yield* lake.background(
              "activity-recovery",
              retention.recover(through).pipe(Effect.andThen(retention.sweep)),
            );
            yield* schedule;
          }),
        );
        lake.onStopping(retention.stop);
        return { service, activity, retention };
      });
    },
    promise({ service, activity, retention }, bridge) {
      function readActivity(
        input: Extract<ActivityRead, { operation: "list" }>,
      ): Promise<ActivityListPage>;
      function readActivity(input: ActivityRead): Promise<Json>;
      function readActivity(input: ActivityRead) {
        return input.operation === "list"
          ? bridge.toPromise(() => activity.list(input))
          : bridge.toPromise(() => activity.read(input, retention));
      }
      service.readActivity = readActivity;
      return service;
    },
  });
  return selected();
}

const sweep = defineWake({ name: "agents/activity-sweep", payload: Schema.Struct({}) });

function registerQueries(ctx: Context): void {
  for (const state of agentRunStateSchema.options.filter((value) => value !== "external"))
    ctx.registerQuery(`agent-run-${state}`, {
      where: q.and(
        q.eq(q.attr(agentAttributes.run), true),
        q.eq(q.attr(agentAttributes.state), state),
      ),
      description: `Agent runs in ${state} state`,
    });
  ctx.registerQuery("agent-run-settled", {
    description: "Managed run with settled custody, regardless of execution success",
    params: ["runId"],
    where: q.and(
      q.eq("id", q.param("runId")),
      q.eq(q.attr(agentAttributes.run), true),
      q.eq(q.attr(agentAttributes.settled), true),
    ),
  });
}

export default agents();

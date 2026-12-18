import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import {
  jsonSchema,
  attributesSchema,
  canonical,
  Fault,
  isFault,
  requireValue,
  q,
  type Attributes,
  type Node,
  type Context,
  type Json,
  type ProcessSpec,
} from "@botlake/core";
import { getFlag } from "@botlake/extension-flags";
import { resolveIdentity } from "@botlake/extension-identity";
import type { ReferenceAddress, ReferenceLibrary, References } from "@botlake/extension-references";
import {
  providerSchema,
  registrationSchema,
  agentMetadata,
  sessionAudience,
  type NativeRegistration,
} from "@botlake/native-session";
import { z } from "zod";

import type { ActivityRead } from "./activity-cli.ts";
import type { ActivityListPage } from "./activity-inspection.ts";
import type { ActivityRetention, ActivityWrite } from "./activity-retention.ts";
import type { RunActivity } from "./activity.ts";
import {
  Catalog,
  agentConfigSchema,
  seatSchema,
  seatOverridesSchema,
  type AgentConfig,
} from "./catalog.ts";
import { initialLifecycleAttributes, runLifecycle, transitionRun } from "./lifecycle.ts";
import { agentLiveness } from "./liveness.ts";
import { NativeSessions } from "./native.ts";
import { agentAttributes, agentRelations, agentLaunchSchema } from "./node-model.ts";
import type { Provider, ProviderName, ProviderRun } from "./providers/contract.ts";
import { builtinProviders } from "./providers/index.ts";

const text = z.compile(z.string().min(1));
const policy = z.compile(z.enum(["stop-on-complete", "close-on-complete"]));
const number = z.compile(z.number());
const failureNoticeWake = "agents/failure-notice";
const failureNoticePrefix = `${failureNoticeWake}/`;
const noticeEnvelope = z.object({
  starter: text,
  substatus: text,
  target: text.optional(),
});
const pendingNotice = z.object({ status: z.literal("pending"), envelope: noticeEnvelope });
type FailureNotice = { id: string } & z.infer<typeof noticeEnvelope>;

export const startSchema = z.compile(
  z.strictObject({
    seat: text,
    cwd: text,
    prompt: text,
    ...seatOverridesSchema.shape,
    requestId: text.optional(),
    target: text.optional(),
    policy: policy.default("stop-on-complete"),
    context: attributesSchema.default({}),
  }),
);

export type AgentOptions = AgentConfig & {
  providers?: Provider[];
  /** Explicitly selected shared library for observing source-owned runs. */
  references?: ReferenceLibrary;
};

export type StartRun = z.input<typeof startSchema>;

export class Agents {
  declare readActivity: {
    (input: Extract<ActivityRead, { operation: "list" }>): Promise<ActivityListPage>;
    (input: ActivityRead): Promise<Json>;
  };
  private readonly providers = new Map<ProviderName, Provider>();
  private readonly seats: Catalog;
  private readonly sessions: NativeSessions;
  private readonly references: References | undefined;
  private reconcileTask: Promise<void> | undefined;
  private notifyFailure: ((notice: FailureNotice) => undefined) | undefined;
  private readonly automaticContinuationGuards = new Set<(parent: Node) => void>();

  constructor(
    private readonly ctx: Context,
    options: AgentOptions,
    private readonly authority: symbol,
    private readonly activity: RunActivity,
    private readonly retention: ActivityRetention,
  ) {
    const { providers, references, ...config } = options;
    this.references = references?.get(ctx);
    const configuration = agentConfigSchema.parse(config);
    this.sessions = new NativeSessions(
      ctx,
      this.authority,
      this.activity,
      configuration.unmanaged?.systemPrompt,
    );

    for (const entry of providers ?? [
      builtinProviders.codex(),
      builtinProviders.pi(),
      builtinProviders.claude(),
    ]) {
      const name = providerSchema.parse(entry.name);
      if (this.providers.has(name)) throw new Fault("collision", `Duplicate provider: ${name}`);
      this.providers.set(name, {
        name,
        doc: entry.doc,
        ...(entry.flag === undefined ? {} : { flag: entry.flag }),
        prepare: entry.prepare.bind(entry),
        finish: entry.finish.bind(entry),
      });
    }

    this.seats = new Catalog(
      [...this.providers.values()],
      configuration.aliases,
      (name) => getFlag(ctx, name)?.value,
    );
    ctx.graph.protect((changes, token) => {
      if (token === this.authority) return;

      for (const change of changes) {
        if (
          change.kind === "node" &&
          (change.before?.attributes[agentAttributes.run] === true ||
            change.after?.attributes[agentAttributes.run] === true)
        )
          throw new Fault("agent-guard", "Tracked runs require the Agents API");
        if (change.kind === "edge") {
          const edge = change.before ?? change.after;
          if (
            edge !== null &&
            (edge.relation === agentRelations.serves ||
              edge.relation === agentRelations.continues) &&
            this.runs().some((run) => run.id === edge.from_id)
          )
            throw new Fault("agent-guard", "Execution authority requires the Agents API");
        }
      }
    });

    ctx.scheduler.register(failureNoticeWake, ({ key }) => {
      if (key.startsWith(failureNoticePrefix))
        this.deliverFailureNotice(key.slice(failureNoticePrefix.length));
    });
    ctx.scheduler.register("agents/reconcile", async () => {
      await this.reconcile();
      ctx.scheduler.schedule("agents/reconcile", ctx.clock.now() + 1000, "agents/reconcile");
    });
  }

  runs(): Node[] {
    return this.ctx.graph.all({
      where: q.eq(q.attr(agentAttributes.run), true),
      includeArchived: true,
    });
  }

  start(raw: StartRun, starter: string | null = null): Node {
    return this.create(raw, starter);
  }

  /** Observe a remote run without importing its execution state or process custody. */
  async follow(source: ReferenceAddress, signal: AbortSignal): Promise<Node> {
    if (this.references === undefined)
      throw new Fault("reference-library", "Configure Agents with a selected reference library");
    return this.references.follow(source, signal, { kinds: ["agent/run"] });
  }

  async reconcile(): Promise<void> {
    if (this.reconcileTask !== undefined) return this.reconcileTask;

    this.reconcileTask = this.reconcileRuns().finally(() => {
      this.reconcileTask = undefined;
    });

    return this.reconcileTask;
  }

  native(raw: z.input<typeof registrationSchema>): unknown {
    const input: NativeRegistration = registrationSchema.parse(raw);

    const writes: ActivityWrite[] = [];
    const binding = this.sessions.observe(
      {
        ...input,
        ...agentMetadata(input, this.ctx.env.bl),
        audience: sessionAudience(input, this.ctx.env.bl),
        cwd: realpathSync(input.cwd),
      },
      writes,
    );
    this.retention.submit(writes);
    return binding;
  }

  async cancel(id: string): Promise<Node> {
    const run = this.run(id);
    if (run.attributes[agentAttributes.external] === true)
      throw new Fault("custody", "External sessions grant no stop authority");
    if (runLifecycle(run).matches("pending")) return this.advance(id, { type: "ABANDON" });
    const spec = agentLaunchSchema.parse(run.attributes[agentAttributes.launch]);

    await this.ctx.processes.cancel(
      text.parse(run.attributes[agentAttributes.handle]),
      spec.owner,
      spec.key,
    );
    await this.reconcile();
    const fact = await this.ctx.processes.get(text.parse(run.attributes[agentAttributes.handle]));
    if (fact.phase !== "terminal")
      throw new Fault("custody", "Cancellation has no terminal evidence");

    return this.run(id);
  }

  retry(id: string): Node {
    return this.ctx.graph.atomic(() => {
      const run = this.run(id);
      if (
        run.attributes[agentAttributes.external] === true ||
        !runLifecycle(run).can({ type: "RETRY" }) ||
        run.attributes[agentAttributes.requestId] !== undefined ||
        this.ctx.graph.edges(id, agentRelations.serves).some((edge) => edge.from_id === id)
      )
        throw new Fault(
          "retry",
          "Retry requires a settled unassigned failure without request binding",
        );

      const resumes = run.attributes[agentAttributes.resumes] === true;
      if (resumes) this.requireSessionAvailable(run);
      return this.advance(
        id,
        { type: "RETRY" },
        {
          [agentAttributes.stoppedAt]: null,
          [agentAttributes.error]: null,
          [agentAttributes.result]: null,
          [agentAttributes.invocation]: null,
          [agentAttributes.handle]: null,
          [agentAttributes.launch]: null,
          [agentAttributes.custody]: null,
          [agentAttributes.sessionId]: resumes
            ? text.parse(run.attributes[agentAttributes.sessionId])
            : null,
          [agentAttributes.sessionConfirmed]: false,
          [agentAttributes.resumes]: resumes,
          [agentAttributes.identity]: resumes
            ? text.parse(run.attributes[agentAttributes.identity])
            : null,
          [agentAttributes.integration]: "unobserved",
          [agentAttributes.observation]: null,
          [agentAttributes.activity]: null,
          [agentAttributes.acknowledged]: false,
        },
      );
    }, this.authority);
  }

  /** Install the selected composition's synchronous sender, used only after settlement commits. */
  deliverFailureNoticesWith(notify: (notice: FailureNotice) => undefined): void {
    if (this.notifyFailure !== undefined)
      throw new Fault("agents", "Failure notices are already configured");
    this.notifyFailure = notify;
  }

  /** Domain policies run synchronously inside continuation admission, never on manual resume. */
  guardAutomaticContinuation(guard: (parent: Node) => void): void {
    this.automaticContinuationGuards.add(guard);
  }

  resume(id: string, prompt: string, requestId?: string, starter: string | null = null): Node {
    return this.continueRun(id, prompt, requestId, "manual", starter);
  }

  resumeAutomatically(id: string, prompt: string, requestId: string): Node {
    return this.continueRun(id, prompt, requestId, "automatic");
  }

  /** Fresh continuation only when custody proves no native worker ever started. */
  recoverLaunch(id: string, prompt: string, requestId: string): Node {
    return this.continueRun(id, prompt, requestId, "recover-launch");
  }

  private continueRun(
    id: string,
    prompt: string,
    requestId: string | undefined,
    mode: "manual" | "automatic" | "recover-launch",
    starter: string | null = null,
  ): Node {
    return this.ctx.graph.atomic(() => {
      const parent = this.run(id);
      if (
        parent.attributes[agentAttributes.external] === true ||
        !runLifecycle(parent).hasTag("settled") ||
        (mode === "recover-launch"
          ? (parent.attributes[agentAttributes.lifecycle] !== "preparationFailed" &&
              parent.attributes[agentAttributes.lifecycle] !== "launchFailed") ||
            parent.attributes[agentAttributes.sessionId] !== undefined
          : parent.attributes[agentAttributes.sessionConfirmed] !== true)
      )
        throw new Fault(
          "resume",
          mode === "recover-launch"
            ? "Launch recovery requires a settled preparation/launch failure without a native session"
            : "Resume requires a settled managed run with verified native session",
        );

      const existing = this.ctx.graph
        .edges(id, agentRelations.continues)
        .find((edge) => edge.to_id === id);
      if (existing !== undefined) {
        const child = this.run(existing.from_id);
        if (
          requestId !== undefined &&
          child.attributes[agentAttributes.requestId] === requestId &&
          child.attributes[agentAttributes.prompt] === prompt
        )
          return child;

        throw new Fault("resume", "Run already has an accepted continuation");
      }
      if (mode !== "manual") for (const guard of this.automaticContinuationGuards) guard(parent);
      if (mode !== "recover-launch") this.requireSessionAvailable(parent);

      const target = this.ctx.graph
        .edges(id, agentRelations.serves)
        .find((edge) => edge.from_id === id)?.to_id;
      const child = this.create(
        {
          seat: text.parse(parent.attributes[agentAttributes.seat]),
          cwd: text.parse(parent.attributes[agentAttributes.cwd]),
          prompt,
          ...(requestId === undefined ? {} : { requestId }),
          ...(target === undefined ? {} : { target }),
          policy: policy.parse(parent.attributes[agentAttributes.policy]),
          context: attributesSchema.parse(parent.attributes[agentAttributes.context]),
        },
        starter,
        parent,
        mode !== "recover-launch",
      );
      this.ctx.graph.connect(child.id, id, agentRelations.continues);

      return child;
    }, this.authority);
  }

  async acknowledge(id: string): Promise<Node> {
    const run = this.run(id);
    if (run.attributes[agentAttributes.external] === true)
      throw new Fault("custody", "Only settled managed runs may acknowledge custody");
    const lifecycle = runLifecycle(run);
    if (!lifecycle.hasTag("settled"))
      throw new Fault("custody", "Only settled managed runs may acknowledge custody");

    if (!lifecycle.hasTag("unlaunched")) {
      const spec = agentLaunchSchema.parse(run.attributes[agentAttributes.launch]);
      const owned = await this.ctx.processes.listOwned(spec.owner);
      const fact = owned.find((entry) => entry.key === spec.key);
      if (fact !== undefined)
        await this.ctx.processes.acknowledge(fact.handle, spec.owner, spec.key);
    }

    return this.setAttributes(id, { [agentAttributes.acknowledged]: true });
  }

  catalog(name?: string, all = false, showSystemPrompt = false): unknown {
    if (name !== undefined) return this.seats.show(name, showSystemPrompt);

    const aliases = this.seats.list(all);
    return {
      providers: [...this.providers.keys()].filter((entry) => Object.hasOwn(aliases, entry)),
      aliases,
    };
  }

  async startResource(): Promise<void> {
    await this.reconcile();
    const pending = this.ctx.scheduler.pending().find((wake) => wake.key === "agents/reconcile");
    if (pending === undefined)
      this.ctx.scheduler.schedule(
        "agents/reconcile",
        this.ctx.clock.now() + 1000,
        "agents/reconcile",
      );
  }

  async stop(): Promise<void> {
    await this.reconcileTask;
  }

  // -- Private helpers --

  private create(raw: StartRun, starter: string | null, parent?: Node, resumeSession = true): Node {
    const input = startSchema.parse(raw);
    const cwd = admissionDirectory(input.cwd);
    const request = Object.fromEntries(
      Object.entries({ ...input, cwd }).filter(([, value]) => value !== undefined),
    );

    const hash = fingerprint({
      operation: parent === undefined ? "start" : resumeSession ? "resume" : "recover-launch",
      parent: parent?.id ?? null,
      input: request,
    });

    return this.ctx.graph.atomic(() => {
      if (input.requestId !== undefined) {
        const existing = this.runs().find(
          (run) => run.attributes[agentAttributes.requestId] === input.requestId,
        );
        if (existing !== undefined) {
          if (existing.attributes[agentAttributes.requestHash] !== hash)
            throw new Fault("replay", "Request ID was used with different input");
          return existing;
        }
      }

      if (input.target !== undefined) {
        const target = this.ctx.graph.show(input.target);
        if (target.reference !== null)
          throw new Fault("reference-target", "Start the agent in the task's owning lake", {
            id: input.target,
            lakeId: target.reference.lakeId,
            workspace: target.reference.workspace,
            nodeId: target.reference.nodeId,
          });
      }

      const seat =
        parent === undefined
          ? this.seats.resolve(
              input.seat,
              { cwd, workspace: this.ctx.workspace },
              {
                model: input.model,
                effort: input.effort,
                extraArgs: input.extraArgs,
              },
            )
          : seatSchema.parse(parent.attributes[agentAttributes.settings]);
      if (!this.providers.has(seat.provider))
        throw new Fault("provider", `Provider unavailable: ${seat.provider}`);

      if (input.target !== undefined) {
        if (this.ctx.graph.show(input.target).state !== "active")
          throw new Fault("assignment", "Assignment target must be active");
        if (
          this.runs().some(
            (run) =>
              this.active(run) &&
              this.ctx.graph.edge(run.id, input.target ?? "", agentRelations.serves) !== null,
          )
        )
          throw new Fault("assignment", "Target already has an active writer");
      }

      const attrs: Attributes = {
        [agentAttributes.run]: true,
        ...initialLifecycleAttributes(),
        [agentAttributes.accepted]: true,
        [agentAttributes.attempt]: 0,
        [agentAttributes.provider]: seat.provider,
        [agentAttributes.audience]: "agent",
        [agentAttributes.seat]: input.seat,
        [agentAttributes.cwd]: cwd,
        [agentAttributes.prompt]: input.prompt,
        [agentAttributes.policy]: input.policy,
        [agentAttributes.context]: input.context,
        ...(starter === null ? {} : { [agentAttributes.starter]: starter }),
        ...(parent === undefined || !resumeSession
          ? {}
          : {
              [agentAttributes.sessionId]: text.parse(parent.attributes[agentAttributes.sessionId]),
              [agentAttributes.identity]: text.parse(parent.attributes[agentAttributes.identity]),
            }),
        [agentAttributes.resumes]: parent !== undefined && resumeSession,
        [agentAttributes.sessionConfirmed]: false,
        [agentAttributes.integration]: "unobserved",
        [agentAttributes.settings]: jsonSchema.parse(
          parent === undefined
            ? {
                ...seat,
                systemPrompt: [
                  seat.systemPrompt,
                  ...(input.target === undefined
                    ? []
                    : [
                        `You serve task ${input.target}. ${
                          input.policy === "close-on-complete"
                            ? "Close the task yourself only when its intended outcome is satisfied."
                            : "Stop after reporting results; completing the process does not close the task."
                        }`,
                      ]),
                ]
                  .filter((part) => part.length > 0)
                  .join("\n\n"),
              }
            : parent.attributes[agentAttributes.settings],
        ),
      };

      if (input.requestId !== undefined) {
        attrs[agentAttributes.requestId] = input.requestId;
        attrs[agentAttributes.requestHash] = hash;
      }

      const run = this.ctx.graph.add({ title: `Agent ${input.seat}`, attributes: attrs });

      if (input.target !== undefined)
        this.ctx.graph.connect(run.id, input.target, agentRelations.serves);

      return run;
    }, this.authority);
  }

  private async reconcileRuns(): Promise<void> {
    const owned = await this.ctx.processes.listOwned("agents");
    for (let run of this.runs().filter((row) => this.active(row))) {
      try {
        if (runLifecycle(run).matches("pending")) run = this.begin(run);
        if (!runLifecycle(run).hasTag("launched")) continue;

        const invocation = text.parse(run.attributes[agentAttributes.invocation]);
        const spec = agentLaunchSchema.parse(run.attributes[agentAttributes.launch]);
        let fact = owned.find((entry) => entry.owner === spec.owner && entry.key === spec.key);
        fact ??= await this.ctx.processes.launch(spec);
        const current = this.run(run.id);
        if (current.attributes[agentAttributes.invocation] !== invocation) continue;

        if (current.attributes[agentAttributes.handle] !== fact.handle)
          run = this.setAttributes(run.id, { [agentAttributes.handle]: fact.handle });
        if (fact.phase !== "terminal") continue;

        if (fact.launch_failure !== undefined) {
          this.advance(
            run.id,
            { type: "LAUNCH_FAILED" },
            {
              [agentAttributes.error]: fact.launch_failure.message,
            },
          );
          continue;
        }

        if (fact.cancellation?.stop === "uncertain") {
          this.advance(
            run.id,
            { type: "STOP_UNCERTAIN" },
            {
              [agentAttributes.custody]: jsonSchema.parse(fact),
            },
          );
          continue;
        }

        if (fact.exit === undefined && fact.cancellation === undefined) {
          this.advance(
            run.id,
            { type: "RECONCILIATION_FAILED" },
            {
              [agentAttributes.error]: "Terminal custody has no observed exit",
            },
          );
          continue;
        }

        const [stdout, stderr] = await Promise.all([
          Bun.file(fact.output.stdout_ref).text(),
          Bun.file(fact.output.stderr_ref).text(),
        ]);
        const definition = this.providerRun(run);
        const outcome = requireValue(
          this.providers.get(definition.provider),
          "Provider unavailable",
        ).finish(definition, fact.exit?.code ?? 1, stdout, stderr);

        let integrationError: string | null = null;
        if (outcome.sessionId !== null) {
          try {
            this.sessions.fromOutput(this.run(run.id), outcome.sessionId);
          } catch (error) {
            integrationError = String(error);
          }
        }
        if (outcome.usage !== undefined && outcome.usage !== null)
          this.activity.recordUsage(this.run(run.id), outcome.usage);

        this.advance(
          run.id,
          {
            type:
              fact.cancellation !== undefined
                ? "CANCELLED"
                : integrationError !== null
                  ? "SESSION_FAILED"
                  : outcome.success
                    ? "COMPLETED"
                    : "EXECUTION_FAILED",
          },
          {
            ...(integrationError === null ? {} : { [agentAttributes.sessionConfirmed]: false }),
            [agentAttributes.result]: outcome.result,
            [agentAttributes.error]:
              integrationError ?? (fact.cancellation === undefined ? outcome.error : null),
            [agentAttributes.custody]: jsonSchema.parse(fact),
          },
        );
      } catch (error) {
        this.advance(
          run.id,
          { type: "RECONCILIATION_FAILED" },
          {
            [agentAttributes.error]: String(error),
          },
        );
      }
    }
  }

  private active(run: Node): boolean {
    return (
      run.attributes[agentAttributes.external] !== true && !runLifecycle(run).hasTag("settled")
    );
  }

  /** Whether a verified session has no other tracked writer; silence never releases custody. */
  sessionAvailable(id: string): boolean {
    const candidate = this.run(id);
    const sessionId = text.parse(candidate.attributes[agentAttributes.sessionId]);
    return !this.runs().some((run) => {
      if (
        run.id === candidate.id ||
        run.attributes[agentAttributes.provider] !==
          candidate.attributes[agentAttributes.provider] ||
        run.attributes[agentAttributes.sessionId] !== sessionId
      )
        return false;
      const liveness = agentLiveness(run);
      // An idle external turn still owns its session; only session-end releases it.
      return liveness.kind === "external"
        ? liveness.observation?.activity !== "ended"
        : !liveness.settled;
    });
  }

  private requireSessionAvailable(candidate: Node): void {
    if (!this.sessionAvailable(candidate.id))
      throw new Fault("resume", "Native session already has an active writer");
  }

  private begin(run: Node): Node {
    return this.ctx.graph.atomic(() => {
      const current = this.run(run.id);
      if (!runLifecycle(current).can({ type: "LAUNCH" }))
        throw new Fault("attempt", "Run is not ready");
      const target = this.ctx.graph
        .edges(run.id, agentRelations.serves)
        .find((edge) => edge.from_id === run.id);
      if (
        target !== undefined &&
        this.ctx.graph.all({ ready: true, where: q.eq("id", target.to_id) }).length === 0
      )
        return current;

      if (current.attributes[agentAttributes.resumes] === true)
        this.requireSessionAvailable(current);
      const invocation = crypto.randomUUID();
      const definition = this.providerRun(current);
      const plan = requireValue(
        this.providers.get(definition.provider),
        "Provider unavailable",
      ).prepare(definition);
      const resumedIdentity = definition.resumes
        ? text.parse(current.attributes[agentAttributes.identity])
        : undefined;
      const trackingEnv: Record<string, string> = {
        BL_AGENT_SEAT: text.parse(current.attributes[agentAttributes.seat]),
        ...(definition.model === undefined ? {} : { BL_MODEL: definition.model }),
        ...(definition.effort === undefined ? {} : { BL_EFFORT: definition.effort }),
      };
      const spec: ProcessSpec = {
        owner: "agents",
        key: `${current.id}/${invocation}`,
        command: [
          "env",
          ...[
            "BL_ACTOR",
            "BL_AUDIENCE",
            "BL_AGENT_SEAT",
            "BL_MODEL",
            "BL_EFFORT",
            "BL_NATIVE_SESSION_ID",
            "BL_NATIVE_PROVIDER",
            "PI_SUBAGENT",
            "PI_SUBAGENT_CHILD",
          ].flatMap((key) =>
            key === "BL_ACTOR" || trackingEnv[key] === undefined ? ["-u", key] : [],
          ),
          ...(resumedIdentity === undefined ? [] : [`BL_ACTOR=${resumedIdentity}`]),
          ...plan.command,
        ],
        cwd: definition.cwd,
        stdin: plan.stdin,
        env: {
          ...Object.fromEntries(Object.entries(plan.env).filter(([key]) => key !== "BL_AUDIENCE")),
          ...trackingEnv,
          BL_WORKSPACE: this.ctx.workspace,
          BL_RUN_REFERENCE: `${current.id}:${invocation}`,
        },
      };

      const launched = this.advance(
        current.id,
        { type: "LAUNCH" },
        {
          [agentAttributes.invocation]: invocation,
          [agentAttributes.attempt]: number.parse(current.attributes[agentAttributes.attempt]) + 1,
          [agentAttributes.launch]: jsonSchema.parse(spec),
        },
      );
      this.activity.create(launched, invocation);
      return this.run(current.id);
    }, this.authority);
  }

  private advance(
    id: string,
    event: Parameters<typeof transitionRun>[1],
    attributes: Attributes = {},
  ): Node {
    return this.ctx.graph.atomic(() => {
      const update = transitionRun(this.run(id), event);
      const values: Attributes = {};
      const removals: Attributes = {};
      // Null clears optional evidence; non-null documents replace the previous observation.
      for (const [key, value] of Object.entries(attributes)) {
        if (value === null) removals[key] = null;
        else values[key] = value;
      }
      if (Object.keys(values).length > 0) this.ctx.graph.setAttributes(id, values);
      const run = this.ctx.graph.update(id, {
        ...update,
        attributes: {
          ...removals,
          ...update.attributes,
          ...(update.attributes[agentAttributes.settled] === true
            ? { [agentAttributes.stoppedAt]: this.ctx.clock.now() }
            : {}),
        },
      });
      if (runLifecycle(run).hasTag("settled")) {
        this.activity.settle(run);
        if (run.attributes[agentAttributes.state] === "failed") this.queueFailureNotice(run);
      }
      return run;
    }, this.authority);
  }

  private queueFailureNotice(run: Node): void {
    const starter = run.attributes[agentAttributes.starter];
    if (
      this.notifyFailure === undefined ||
      run.attributes[agentAttributes.failureNotice] !== undefined ||
      typeof starter !== "string" ||
      resolveIdentity(this.ctx.graph, starter) === undefined
    )
      return;

    const id = run.id;
    const target = this.ctx.graph
      .edges(id, agentRelations.serves)
      .find((edge) => edge.from_id === id)?.to_id;
    this.ctx.graph.setAttributes(id, {
      [agentAttributes.failureNotice]: {
        status: "pending",
        envelope: {
          starter,
          substatus: text.parse(run.attributes[agentAttributes.substatus]),
          ...(target === undefined ? {} : { target }),
        },
      },
    });
    this.ctx.scheduler.schedule(
      `${failureNoticePrefix}${id}`,
      this.ctx.clock.now(),
      failureNoticeWake,
    );
  }

  private deliverFailureNotice(id: string): void {
    const [run] = this.ctx.graph.all({
      where: q.and(q.eq("id", id), q.eq(q.attr(agentAttributes.run), true)),
      includeArchived: true,
    });
    const pending = pendingNotice.safeParse(run?.attributes[agentAttributes.failureNotice]);
    if (!pending.success) return;

    try {
      const notify = this.notifyFailure;
      if (notify === undefined)
        throw new Fault(
          "mail-not-configured",
          "No Mail–Agents sender composed for the queued notice",
        );
      // The Mail record and marker commit together, even if the scheduler replays this wake.
      this.ctx.graph.atomic(() => {
        notify({ id, ...pending.data.envelope });
        this.ctx.graph.setAttributes(id, {
          [agentAttributes.failureNotice]: { status: "recorded" },
        });
      }, this.authority);
    } catch (error) {
      if (!isFault(error)) throw error;
      this.setAttributes(id, {
        [agentAttributes.failureNotice]: {
          status: "refused",
          code: error.code,
          message: error.message,
        },
      });
    }
  }

  private setAttributes(id: string, attributes: Attributes): Node {
    return this.ctx.graph.atomic(
      () => this.ctx.graph.setAttributes(id, attributes),
      this.authority,
    );
  }

  private run(id: string): Node {
    const run = this.ctx.graph.show(id);
    if (run.attributes[agentAttributes.run] !== true)
      throw new Fault("run", "Expected tracked run");

    return run;
  }

  private providerRun(run: Node): ProviderRun {
    const seat = seatSchema.parse(run.attributes[agentAttributes.settings]);

    return {
      provider: seat.provider,
      cwd: text.parse(run.attributes[agentAttributes.cwd]),
      prompt: text.parse(run.attributes[agentAttributes.prompt]),
      ...(run.attributes[agentAttributes.resumes] === true
        ? { resumes: true, sessionId: text.parse(run.attributes[agentAttributes.sessionId]) }
        : { resumes: false }),
      model: seat.model,
      effort: seat.effort,
      extraArgs: seat.extraArgs,
      systemPrompt: seat.systemPrompt,
    };
  }
}

// -- Private helpers --

function admissionDirectory(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      throw new Fault("cwd", `Agent working directory is unavailable: ${cwd}`, {
        cwd,
        code: error.code,
      });
    throw error;
  }
}

function fingerprint(value: unknown): string {
  return createHash("sha256")
    .update(canonical(jsonSchema.parse(value)))
    .digest("hex");
}

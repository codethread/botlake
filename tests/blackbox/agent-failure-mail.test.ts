import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Fault, ManualClock, Runtime, type ProcessFact, type Processes } from "@botlake/core";
import { agents, agentAttributes as a } from "@botlake/extension-agents";
import { identity } from "@botlake/extension-identity";
import { mail } from "@botlake/extension-mail";
import { mailAgents } from "@botlake/extension-mail-agents";
import { z } from "zod";

import { system } from "./fixtures/system.ts";

const idSchema = z.object({ id: z.string() });
const identitySchema = z.object({ identity: z.string() });
const noticeSubject = (id: string) => `Agent run ${id} failed (execution)`;

test("only a known starter gets one safe notice per failed run; a mail refusal does not block settlement", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("failure-mail", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-work",
      "./agents.ts",
      "@botlake/extension-mail",
      "./delivery.ts",
      "./mail-policy.ts",
    ]);
    const child = join(workspace, "claude-fixture.ts");
    await Bun.write(
      child,
      `switch ((await Bun.stdin.text()).trim()) {
  case "fail":
    console.error("synthetic_token=not-a-real-secret");
    process.exitCode = 1;
    break;
  case "malformed":
    process.stdout.write("{");
    console.error("fixture stderr");
    process.exitCode = 9;
    break;
  case "signal":
    process.kill(process.pid, "SIGTERM");
    break;
  default:
    console.log(JSON.stringify({session_id: "worker-session", result: "done"}));
}
`,
    );
    await Bun.write(
      join(workspace, "agents.ts"),
      `import { agents, builtinProviders } from "@botlake/extension-agents";
export default agents({ providers: [builtinProviders.claude({ command: ["bun", ${JSON.stringify(child)}] })] });
`,
    );
    await Bun.write(
      join(workspace, "delivery.ts"),
      `import mail from "@botlake/extension-mail";
import { mailAgents } from "@botlake/extension-mail-agents";
import agents from "./agents.ts";
export default mailAgents({ agents, mail });
`,
    );
    await Bun.write(
      join(workspace, "mail-policy.ts"),
      `import { Fault, q } from "@botlake/core";
import { agentAttributes as a } from "@botlake/extension-agents";
import { mailAttributes as m, mailRelations } from "@botlake/extension-mail";
export default {
  name: "mail-policy",
  activate(ctx) {
    ctx.graph.protect((changes) => {
      for (const change of changes) {
        if (change.kind !== "node" || change.before !== null || change.after?.attributes[m.message] !== true) continue;
        const target = ctx.graph.edges(change.after.id, mailRelations.about).find(edge => edge.from_id === change.after.id);
        if (target && ctx.graph.show(target.to_id).title === "Refuse notice") {
          throw new Fault("fixture-mail-refused", "Fixture refuses only the mail record");
        }
      }
    });
    ctx.registerQuery("fixture-notice-refused", {
      description: "Observe the fixture's recorded mail refusal",
      params: ["id"],
      where: q.and(q.eq("id", q.param("id")), q.eq(q.attr(a.failureNotice, "status"), "refused")),
    });
  },
};
`,
    );

    await host.botlake(["lake", "start", "--workspace", workspace]);
    const prefix = ["--workspace", workspace];
    const register = async (name: string, event = "session-start") =>
      identitySchema.parse(
        await host.bl(workspace, "agent", {
          command: "native",
          provider: "pi",
          cwd: workspace,
          nativeSessionId: name,
          event,
        }),
      ).identity;
    const starter = await register("starter-session");
    const assignee = await register("assignee-session");
    const inactive = await register("inactive-session", "session-end");
    const makeTask = async (title: string) =>
      idSchema.parse(
        await host.bl(workspace, "work", { command: "create", purpose: "implementation", title }),
      ).id;
    const target = await makeTask("Work");
    expect(
      await host.cli([...prefix, "--identity", assignee, "work", "claim", target]),
    ).toMatchObject({
      assignment: { assignee },
    });

    const start = async (prompt: string, caller = starter, flags: string[] = []) =>
      idSchema.parse(
        await host.cli([
          ...prefix,
          "--identity",
          caller,
          "agent",
          "start",
          "--seat",
          "claude",
          "--cwd",
          workspace,
          "--prompt",
          prompt,
          ...flags,
        ]),
      ).id;
    const wait = async (query: string, params: object, minCount = 1) => {
      expect(
        await host.bl(workspace, "await", { query, params, minCount, timeoutSecs: 10 }),
      ).toMatchObject({ reason: "satisfied" });
    };
    const settled = (runId: string) => wait("agent-run-settled", { runId });
    const showError = (runId: string) =>
      host.cli([...prefix, "agent", "show", runId, "--show-error"]);
    const sent = (recipient: string, subject: string) =>
      host.cli([
        ...prefix,
        "--identity",
        starter,
        "mail",
        "list",
        "--to",
        recipient,
        "--subject",
        subject,
        "--lean=false",
      ]);
    const flags = ["--target", target, "--request-id", "failure"];
    const failed = await start("fail", starter, flags);
    await settled(failed);
    expect(await showError(failed)).toMatchObject({
      state: "failed",
      substatus: "execution",
      error: "Claude returned no JSON output (exit 1)\nsynthetic_token=not-a-real-secret",
    });
    await wait("mail-pending", { recipient: starter });
    expect(await sent(starter, noticeSubject(failed))).toMatchObject({
      messages: [
        {
          from: "agents",
          to: starter,
          status: "sent",
          about: [target],
          body: `See bl agent show ${failed} --show-error for details.`,
        },
      ],
    });
    expect(await sent(assignee, noticeSubject(failed))).toMatchObject({ messages: [] });
    expect(await start("fail", assignee, flags)).toBe(failed);

    const retry = await start("fail");
    await settled(retry);
    await wait("mail-pending", { recipient: starter }, 2);
    // A separate run is retryable without a target or request key. Retry under a different identity.
    await host.cli([...prefix, "--identity", assignee, "agent", "retry", retry]);
    await settled(retry);
    expect(await showError(retry)).toMatchObject({ state: "failed", attempt: 2 });

    const malformed = await start("malformed", "unknown-caller");
    await settled(malformed);
    const malformedDetails = z
      .object({ state: z.string(), error: z.string() })
      .parse(await showError(malformed));
    expect(malformedDetails.state).toBe("failed");
    expect(malformedDetails.error).toMatch(
      /^Malformed claude output: exit 9: SyntaxError:.*\nfixture stderr$/u,
    );
    const signalled = await start("signal", "unknown-caller");
    await settled(signalled);
    expect(await showError(signalled)).toMatchObject({
      state: "failed",
      error: "Claude returned no JSON output (no observed exit code)",
    });

    const completed = await start("complete", starter, ["--target", target]);
    await settled(completed);
    expect(await showError(completed)).toMatchObject({ state: "stopped", substatus: "completed" });

    const undeliverable = await start("fail", inactive);
    await settled(undeliverable);
    const refused = await start("fail", starter, ["--target", await makeTask("Refuse notice")]);
    await settled(refused);
    await wait("fixture-notice-refused", { id: refused });
    expect(await showError(refused)).toMatchObject({
      state: "failed",
      substatus: "execution",
      settled: true,
    });
    expect(await host.bl(workspace, "node", { command: "show", id: refused })).toMatchObject({
      attributes: { [a.failureNotice]: { status: "refused", code: "fixture-mail-refused" } },
    });

    const all = z.object({
      messages: z.array(z.object({ subject: z.string(), to: z.string(), status: z.string() })),
    });
    const messages = all.parse(
      await host.cli([...prefix, "--identity", starter, "mail", "list"]),
    ).messages;
    const bySubject = (left: { subject: string }, right: { subject: string }) =>
      left.subject.localeCompare(right.subject);
    expect(messages.toSorted(bySubject)).toEqual(
      [
        { subject: noticeSubject(failed), to: starter, status: "sent" },
        { subject: noticeSubject(retry), to: starter, status: "sent" },
        { subject: noticeSubject(undeliverable), to: inactive, status: "undeliverable" },
      ].toSorted(bySubject),
    );
  } finally {
    await host.close();
  }
}, 60_000);

test("a protected failure notice survives restart and retry; stale wakes and missing senders do not loop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bl-failure-notice-"));
  const stdout = join(dir, "stdout");
  const stderr = join(dir, "stderr");
  await Bun.write(stdout, "");
  await Bun.write(stderr, "");
  let fact: ProcessFact | undefined;
  const unavailable = async (): Promise<never> => {
    throw new Error("Not used by this test");
  };
  const processes: Processes = {
    listOwned: async () => (fact === undefined ? [] : [fact]),
    launch: async ({ owner, key }) =>
      (fact = {
        owner,
        key,
        handle: "fixture-child",
        phase: "terminal",
        exit: { code: 1, signal: null },
        output: { stdout_ref: stdout, stderr_ref: stderr },
      }),
    get: unavailable,
    cancel: unavailable,
    acknowledge: unavailable,
  };
  const clock = new ManualClock();
  let refuseSettlement = true;
  const open = async (withSender = true) => {
    const runtime = new Runtime({ database: join(dir, "lake.sqlite"), clock, processes });
    const runs = agents();
    const mailbox = mail();
    await runtime.start([
      identity(),
      runs,
      mailbox,
      ...(withSender ? [mailAgents({ agents: runs, mail: mailbox })] : []),
      {
        name: "settlement-policy",
        activate(ctx) {
          ctx.graph.protect((changes) => {
            if (!refuseSettlement) return;
            for (const change of changes)
              if (change.kind === "node" && change.after?.attributes[a.settled] === true)
                throw new Fault("fixture-settlement-refused", "Fixture refuses settlement");
          });
        },
      },
    ]);
    return runtime;
  };
  let runtime = await open();
  try {
    const register = async (name: string) =>
      identitySchema.extend({ nodeId: z.string(), runId: z.string() }).parse(
        await runtime.invoke("agent", {
          command: "native",
          provider: "pi",
          cwd: dir,
          nativeSessionId: name,
        }),
      );
    const { identity: starter } = await register("restart-starter");
    const other = await register("other-identity");
    const inbox = (recipient = starter) =>
      runtime.invoke("mail", { command: "inbox" }, { identity: recipient });
    const start = async () =>
      idSchema.parse(
        await runtime.invoke(
          "agent",
          { command: "start", seat: "claude", cwd: dir, prompt: "fail" },
          { identity: starter },
        ),
      ).id;
    const notices = () =>
      runtime.scheduler.pending().filter(({ handler }) => handler === "agents/failure-notice");
    const tick = async (at = clock.now()) => {
      clock.advance(at);
      runtime.scheduler.tick();
      await runtime.drain();
    };
    const id = await start();
    expect(await runtime.invoke("agent", { command: "show", id })).toMatchObject({
      settled: false,
    });
    expect(notices()).toEqual([]);
    expect(await inbox()).toMatchObject({ messages: [] });

    refuseSettlement = false;
    await runtime.invoke("agent", { command: "reconcile" });
    expect(await runtime.invoke("agent", { command: "show", id })).toMatchObject({ settled: true });
    expect(await inbox()).toMatchObject({ messages: [] });
    const [wake] = notices();
    if (wake === undefined) throw new Error("Settled failure has no durable wake");
    await runtime.invoke("agent", { command: "retry", id }, { identity: other.identity });
    expect(await runtime.invoke("agent", { command: "show", id })).toMatchObject({
      settled: true,
      attempt: 2,
    });
    expect(notices()).toEqual([wake]);

    const replacement = { id, starter: other.identity, substatus: "forged", target: other.nodeId };
    const generation = runtime.scheduler.schedule(wake.key, 1000, wake.handler, replacement);
    runtime.scheduler.schedule("forged-key", clock.now(), wake.handler, replacement);
    runtime.scheduler.schedule(`${wake.handler}/${other.runId}`, clock.now(), wake.handler, {
      ...replacement,
      id: other.runId,
    });
    await tick();
    expect(notices()).toMatchObject([{ key: wake.key, generation }]);
    expect(await inbox()).toMatchObject({ messages: [] });
    expect(await inbox(other.identity)).toMatchObject({ messages: [] });
    expect(runtime.errors).toEqual([]);
    await runtime.stop();

    runtime = await open();
    await tick(1000);
    const expected = { messages: [{ subject: noticeSubject(id), about: [] }] };
    expect(await inbox()).toMatchObject(expected);
    expect(await inbox(other.identity)).toMatchObject({ messages: [] });
    // Redeliver as if the process stopped after sending but before wake completion.
    runtime.scheduler.schedule(wake.key, clock.now(), wake.handler, wake.payload);
    await tick();
    expect(await inbox()).toMatchObject(expected);
    expect(notices()).toEqual([]);

    const unsent = await start();
    expect(notices()).toMatchObject([{ key: `${wake.handler}/${unsent}` }]);
    await runtime.stop();
    runtime = await open(false);
    await tick();
    expect(runtime.graph.show(unsent).attributes[a.failureNotice]).toMatchObject({
      status: "refused",
      code: "mail-not-configured",
    });
    expect(notices()).toEqual([]);
    await tick(4000);
    expect(runtime.errors).toEqual([]);
    expect(await inbox()).toMatchObject(expected);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

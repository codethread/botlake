import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { source, system } from "./fixtures/system.ts";

for (const script of ["smoke", "lifecycle-smoke", "startup"])
  test(`Mail ${script} passes disposable SQLite verification`, async () => {
    const child = Bun.spawn(["bun", `scripts/mail-graph/${script}.ts`], {
      cwd: source,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, `${stderr}\n${stdout}`).toBe(0);
    expect(z.object({ passed: z.literal(true) }).parse(JSON.parse(stdout))).toEqual({
      passed: true,
    });
  }, 60_000);

test("packed ct-config exposes inert Mail descriptors and composes its exact Agents binding", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("ct-mail", []);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl(workspace, "mail", { command: "inbox" }, false)).toContain("Unknown op");
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    const lakeModule = join(workspace, ".botlake/lake.ts");
    await Bun.write(
      lakeModule,
      `import {createLake} from "@botlake/core";
import identity from "@botlake/extension-identity";
import batteries from "@botlake/extension-batteries";
import {agents, flags, references, mail, mailIdentity, mailAgents} from "@botlake/extension-ct-config";
export const lake=createLake({name:"ct-mail", extensions:[identity, batteries, agents, flags, references, mail, mailIdentity, mailAgents]});`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    for (const [provider, seconds] of Object.entries({ codex: 43200, claude: 3600, pi: 300 })) {
      expect(await host.bl(workspace, "mail", { command: "idle-window", provider })).toEqual({
        seconds,
      });
    }
    const observed = z.object({ identity: z.string() }).parse(
      await host.bl(workspace, "agent", {
        command: "native",
        provider: "pi",
        nativeSessionId: "preset-mail",
        cwd: workspace,
        event: "agent-start",
      }),
    );
    const mail = (input: unknown) =>
      host.cli([
        "--workspace",
        workspace,
        "--identity",
        observed.identity,
        "--input",
        JSON.stringify(input),
        "mail",
      ]);
    const message = z.object({ id: z.string(), from: z.string(), status: z.literal("sent") }).parse(
      await mail({
        command: "send",
        to: observed.identity,
        subject: "Preset mail",
        body: "The configured Mail descriptors share their declared prerequisites.",
      }),
    );
    expect(message.from).toBe(observed.identity);
    expect(await mail({ command: "inbox" })).toMatchObject({
      messages: [{ id: message.id }],
      nextOffset: null,
    });
    const inactive = z
      .object({
        id: z.string(),
        status: z.literal("undeliverable"),
        reason: z.literal("recipient_inactive"),
      })
      .parse(
        await mail({
          command: "send",
          to: "inactive-agent",
          subject: "Inactive",
          body: "No automatic retry",
        }),
      );
    expect(
      await host.bl(workspace, "await", {
        query: "mail-undeliverable",
        params: { id: inactive.id },
        minCount: 1,
        timeoutSecs: 0,
      }),
    ).toMatchObject({ reason: "satisfied" });
    await mail({ command: "ack", id: message.id });
    await host.botlake(["lake", "restart", "--workspace", workspace]);
    expect(await host.bl(workspace, "mail", { command: "read", id: message.id })).toMatchObject({
      status: "acknowledged",
      body: "The configured Mail descriptors share their declared prerequisites.",
    });
  } finally {
    await host.close();
  }
}, 60_000);

test("closing an empty external session keeps it only when Mail links to it", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("mail-retains-identity", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "@botlake/extension-agents",
      "@botlake/extension-mail",
      "@botlake/extension-mail-identity",
    ]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const native = (nativeSessionId: string, event: "session-start" | "session-end") =>
      host.bl(workspace, "agent", {
        command: "native",
        provider: "pi",
        cwd: workspace,
        nativeSessionId,
        event,
      });
    const binding = z.object({ identity: z.string(), nodeId: z.string(), runId: z.string() });
    const linked = binding.parse(await native("linked", "session-start"));
    const message = z.object({ id: z.string(), status: z.literal("sent") }).parse(
      await host.bl(workspace, "mail", {
        command: "send",
        to: linked.identity,
        subject: "Reference the session",
        body: "Fixture mail",
      }),
    );
    const awaitLink = () =>
      host.bl(workspace, "await", {
        query: "mail-received-by-node",
        params: { identityNode: linked.nodeId },
        minCount: 1,
        timeoutSecs: 5,
      });
    expect(await awaitLink()).toMatchObject({ reason: "satisfied" });

    const isolated = binding.parse(await native("isolated", "session-start"));
    expect(await native("isolated", "session-end")).toMatchObject(isolated);
    expect(
      await host.bl(workspace, "node", { command: "show", id: isolated.nodeId }, false),
    ).toContain("not-found");
    expect(
      await host.bl(workspace, "node", { command: "show", id: isolated.runId }, false),
    ).toContain("not-found");

    expect(await native("linked", "session-end")).toMatchObject(linked);
    expect(
      await host.bl(workspace, "identity", { command: "show", identity: linked.identity }),
    ).toMatchObject({ id: linked.nodeId, state: "closed" });
    expect(
      await host.bl(workspace, "agent", {
        command: "activity",
        operation: "list",
        id: linked.runId,
      }),
    ).toMatchObject({ events: [{ kind: "session-started" }, { kind: "session-ended" }] });
    expect(await awaitLink()).toMatchObject({ reason: "satisfied" });
    expect(await host.bl(workspace, "mail", { command: "read", id: message.id })).toMatchObject({
      id: message.id,
      to: linked.identity,
    });
  } finally {
    await host.close();
  }
}, 60_000);

for (const failure of ["missing", "not-directory"] as const)
  test(`packed Mail startup rejects ${failure} resume cwd without failing lake activation`, async () => {
    const host = await system();
    try {
      const workspace = await host.workspace(`mail-cwd-${failure}`, [
        "@botlake/extension-batteries",
        "@botlake/extension-identity",
        "./agents.ts",
        "./mail.ts",
      ]);
      await Bun.write(
        join(workspace, "agents.ts"),
        `import {agents} from "@botlake/extension-agents";
export default agents({providers:[{name:"codex",doc:"Cwd admission fixture",prepare(){return {command:[${JSON.stringify(process.execPath)},"-e","console.log('cwd-fixture-session')"],stdin:"",env:{}}},finish(_run,code,stdout){return {success:code===0,result:"done",error:null,sessionId:stdout.trim()}}}]});`,
      );
      await Bun.write(
        join(workspace, "mail.ts"),
        `import {mail} from "@botlake/extension-mail"; export default mail();`,
      );
      await host.botlake(["lake", "start", "--workspace", workspace]);
      const worktree = join(workspace, "removed-worktree");
      const cwd = join(worktree, "nested");
      await mkdir(cwd, { recursive: true });
      const run = z.object({ id: z.string() }).parse(
        await host.bl(workspace, "agent", {
          command: "start",
          seat: "codex",
          cwd,
          prompt: "Complete normally without task automation",
        }),
      );
      expect(
        await host.bl(workspace, "await", {
          query: "agent-run-settled",
          params: { runId: run.id },
          minCount: 1,
          timeoutSecs: 10,
        }),
      ).toMatchObject({ reason: "satisfied" });
      const observed = z
        .object({
          attributes: z.object({
            "agent/identity": z.string(),
            "agent/lifecycle": z.literal("completed"),
          }),
        })
        .parse(await host.bl(workspace, "node", { command: "show", id: run.id }));
      const recipient = observed.attributes["agent/identity"];
      // Mail alone stores unannounced mail; enabling routing must classify it during resource startup.
      const message = z.object({ id: z.string(), status: z.literal("sent") }).parse(
        await host.bl(workspace, "mail", {
          command: "send",
          to: recipient,
          subject: "Pending at startup",
          body: "Read after resume",
        }),
      );
      await host.botlake(["lake", "stop", "--workspace", workspace]);
      await rm(worktree, { recursive: true });
      if (failure === "not-directory") await Bun.write(worktree, "No longer a directory");
      await Bun.write(
        join(workspace, ".botlake/lake.ts"),
        `import {createLake} from "@botlake/core";
import batteries from "@botlake/extension-batteries";
import identity from "@botlake/extension-identity";
import {mailAgents} from "@botlake/extension-mail-agents";
import agents from "../agents.ts";
import mail from "../mail.ts";
export const lake=createLake({name:${JSON.stringify(`mail-cwd-${failure}`)},extensions:[batteries,identity,agents,mail,mailAgents({agents,mail,graceSecs:300})]});`,
      );
      await host.botlake(["lake", "start", "--workspace", workspace]);
      const refused = z
        .object({
          status: z.literal("undeliverable"),
          reason: z.literal("resume_rejected"),
          detail: z.string(),
        })
        .parse(await host.bl(workspace, "mail", { command: "read", id: message.id }));
      expect(refused.detail).toContain(cwd);
      expect(refused.detail).toContain("working directory is unavailable");
      expect(await host.bl(workspace, "agent", { command: "list" })).toMatchObject({ total: 1 });
      expect(
        await host.bl(
          workspace,
          "agent",
          { command: "resume", id: run.id, prompt: "Manual resume" },
          false,
        ),
      ).toContain("working directory is unavailable");
      expect(
        await host.bl(workspace, "mail", {
          command: "send",
          to: recipient,
          subject: "Fresh refusal",
          body: "No fallback",
        }),
      ).toMatchObject({ status: "undeliverable", reason: "resume_rejected" });
      await host.botlake(["lake", "restart", "--workspace", workspace]);
      expect(await host.bl(workspace, "agent", { command: "list" })).toMatchObject({ total: 1 });
      expect(await host.bl(workspace, "mail", { command: "read", id: message.id })).toMatchObject({
        status: "undeliverable",
        reason: "resume_rejected",
      });
    } finally {
      await host.close();
    }
  }, 60_000);

test("packed Mail startup treats runs settled before stop times as inactive recipients", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("mail-legacy-run", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "./agents.ts",
      "./mail.ts",
    ]);
    await Bun.write(
      join(workspace, "agents.ts"),
      `import {agents} from "@botlake/extension-agents";
export default agents({providers:[{name:"codex",doc:"Legacy run fixture",prepare(){return {command:[${JSON.stringify(process.execPath)},"-e","console.log('legacy-fixture-session')"],stdin:"",env:{}}},finish(_run,code,stdout){return {success:code===0,result:"done",error:null,sessionId:stdout.trim()}}}]});`,
    );
    await Bun.write(
      join(workspace, "mail.ts"),
      `import {mail} from "@botlake/extension-mail"; export default mail();`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const run = z.object({ id: z.string() }).parse(
      await host.bl(workspace, "agent", {
        command: "start",
        seat: "codex",
        cwd: workspace,
        prompt: "Complete normally without task automation",
      }),
    );
    expect(
      await host.bl(workspace, "await", {
        query: "agent-run-settled",
        params: { runId: run.id },
        minCount: 1,
        timeoutSecs: 10,
      }),
    ).toMatchObject({ reason: "satisfied" });
    const recipient = z
      .object({ attributes: z.object({ "agent/identity": z.string() }) })
      .parse(await host.bl(workspace, "node", { command: "show", id: run.id })).attributes[
      "agent/identity"
    ];
    const message = z.object({ id: z.string(), status: z.literal("sent") }).parse(
      await host.bl(workspace, "mail", {
        command: "send",
        to: recipient,
        subject: "Pending for a legacy run",
        body: "Its run has no stop time",
      }),
    );
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    // Agents before 0.4 settled runs without recording when they stopped.
    const db = new Database(join(workspace, ".botlake/world.db"));
    db.run("DELETE FROM attributes WHERE node_id = ? AND key = 'agent/stopped-at'", [run.id]);
    db.close();
    await Bun.write(
      join(workspace, ".botlake/lake.ts"),
      `import {createLake} from "@botlake/core";
import batteries from "@botlake/extension-batteries";
import identity from "@botlake/extension-identity";
import {mailAgents} from "@botlake/extension-mail-agents";
import agents from "../agents.ts";
import mail from "../mail.ts";
export const lake=createLake({name:"mail-legacy-run",extensions:[batteries,identity,agents,mail,mailAgents({agents,mail,graceSecs:300})]});`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl(workspace, "mail", { command: "read", id: message.id })).toMatchObject({
      status: "undeliverable",
      reason: "recipient_inactive",
    });
  } finally {
    await host.close();
  }
}, 60_000);

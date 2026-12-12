import { test, expect } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";

import { agentAttributes } from "@botlake/extension-agents";
import { z } from "zod";

import { system } from "./fixtures/system.ts";

const runSchema = z.compile(
  z.object({ id: z.string(), attributes: z.record(z.string(), z.json()) }),
);
const idRun = z.compile(runSchema.pick({ id: true }));

test("native providers preserve complete evidence on interrupted output and require observed headless sessions", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("providers", [
      "@botlake/extension-batteries",
      "@botlake/extension-identity",
      "./providers.ts",
    ]);
    const executable = join(workspace, "native-cli");
    await Bun.write(
      executable,
      `#!/usr/bin/env bun
import {spawnSync} from "node:child_process";
const args=Bun.argv.slice(2), name=args[1];
if(args[0]!=="--fixture-provider" || !args.includes("--fixture-extra"))throw new Error("Missing configured base/run arguments");
const scenario=(await Bun.stdin.text()).trim();
function option(key){return args[args.indexOf(key)+1];}
if(option("--model")!=="fixture" || !args.includes(name==="codex"?"--json": "--print")) throw new Error("Wrong prepared command: "+JSON.stringify(args));
if(name==="codex" && (!args.includes('model_reasoning_effort="medium"') || !args.includes('developer_instructions="policy"'))) throw new Error("Missing Codex settings");
if(name!=="codex" && (option(name==="pi"?"--thinking":"--effort")!=="medium" || option("--append-system-prompt")!=="policy")) throw new Error("Missing native settings");
const resumed=name==="codex"?args.includes("resume"):args.includes(name==="pi"?"--session":"--resume");
if(args.includes("--session-id"))throw new Error("Fresh sessions must be native-owned");
const session=resumed?(name==="codex"?args.at(-2):option(name==="pi"?"--session":"--resume")):"native-"+crypto.randomUUID();
const [runId,invocation]=process.env.BL_RUN_REFERENCE.split(":");
const binding=spawnSync(process.env.BL_BIN,["--workspace",process.env.BL_WORKSPACE,"--input",JSON.stringify({command:"native",provider:name,cwd:process.cwd(),nativeSessionId:session,runId,invocation}),"agent"],{encoding:"utf8"});
if(binding.status!==0)throw new Error(binding.stderr);
function emit(event){console.log(JSON.stringify(event));}
if(name==="claude") {
  if(scenario==="truncated")process.stdout.write('{"session_id":');
  else emit({session_id:scenario==="no-session"?undefined:session,result:"answer",is_error:scenario==="failed"});
} else {
  if(scenario!=="no-session")emit(name==="codex"?{type:"thread.started",thread_id:session}:{type:"session",id:session});
  if(name==="codex") {
    emit({type:"item.completed",item:{type:"agent_message",text:"answer"}});
    if(scenario==="failed")emit({type:"turn.failed",error:{message:"provider failure"}});
  } else {
    emit({type:"message_end",message:{role:"user",content:"ignored user text"}});
    emit({type:"message_end",message:{role:"assistant",content:[{type:"thinking",text:"private"},{type:"text",text:"first"},{type:"text",text:" "},{type:"text",text:"second"}],stopReason:"stop"}});
    if(scenario==="failed")emit({type:"message_update",message:{role:"assistant",content:[],stopReason:"error",errorMessage:"provider failure"}});
  }
  if(scenario==="truncated")process.stdout.write('{"type":');
}
`,
    );
    await chmod(executable, 0o755);
    await Bun.write(
      join(workspace, "providers.ts"),
      `import {agents,builtinProviders} from "@botlake/extension-agents";
const names=["codex","pi","claude"];
export default agents({providers:names.map(name=>builtinProviders[name]({command:[${JSON.stringify(executable)},"--fixture-provider",name]})),aliases:{...Object.fromEntries(names.map(name=>[name+"-seat",{provider:name,model:"fixture",effort:"medium",extraArgs:["--fixture-extra"],systemPrompt:"policy"}])),review:[{parent:"pi",systemPrompt:"rule".repeat(2000)},{parent:"claude",systemPrompt:()=>{throw new Error("Do not evaluate during inspection");}}]}});`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const catalog = ["--workspace", workspace, "agent", "catalog"];
    const summary = await host.cli([...catalog, "review"]);
    expect(summary).toMatchObject({
      available: true,
      selectedCandidate: 0,
      settings: { provider: "pi" },
    });
    expect(JSON.stringify(summary)).not.toContain("systemPrompt");
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(400);
    const expanded = await host.cli([...catalog, "review", "--show-system-prompt"]);
    expect(expanded).toMatchObject({
      candidates: [{ systemPrompt: "rule".repeat(2000) }, { systemPrompt: { dynamic: true } }],
    });
    expect(expanded).not.toHaveProperty("settings.systemPrompt");
    expect(await host.cli([...catalog, "--show-system-prompt"], false)).toContain(
      "requires a seat name",
    );
    async function settled(id: string): Promise<z.infer<typeof runSchema>> {
      const observation = await host.bl("providers", "await", {
        query: "agent-run-settled",
        params: { runId: id },
        minCount: 1,
        timeoutSecs: 10,
      });
      const run = runSchema.parse(await host.bl("providers", "node", { command: "show", id }));
      expect(observation, `Provider did not settle: ${JSON.stringify(run)}`).toMatchObject({
        reason: "satisfied",
      });
      return run;
    }
    async function verifyResumedRetryIdentity(): Promise<void> {
      const retryParent = idRun.parse(
        await host.bl("providers", "agent", {
          command: "start",
          seat: "codex-seat",
          cwd: workspace,
          prompt: "complete",
        }),
      );
      const retryParentRun = await settled(retryParent.id);
      const identity = z.string().parse(retryParentRun.attributes[agentAttributes.identity]);
      const failedResume = idRun.parse(
        await host.bl("providers", "agent", {
          command: "resume",
          id: retryParentRun.id,
          prompt: "failed",
        }),
      );
      const failedContinuation = await settled(failedResume.id);
      expect(failedContinuation.attributes[agentAttributes.state]).toBe("failed");
      await host.bl("providers", "agent", { command: "retry", id: failedResume.id });
      const retried = await settled(failedResume.id);
      const launch = z
        .object({ command: z.array(z.string()) })
        .parse(retried.attributes[agentAttributes.launch]);
      expect(launch.command).toContain(`BL_ACTOR=${identity}`);
    }

    async function verifyProvider(name: string): Promise<void> {
      for (const scenario of ["complete", "failed", "truncated", "no-session"]) {
        const started = idRun.parse(
          await host.bl("providers", "agent", {
            command: "start",
            seat: `${name}-seat`,
            cwd: workspace,
            prompt: scenario,
          }),
        );
        const run = await settled(started.id);
        const details = await host.cli([
          "--workspace",
          workspace,
          "agent",
          "show",
          started.id,
          "--show-prompt",
          "--show-result",
          "--show-error",
          "--show-settings",
          "--show-launch",
        ]);
        expect(details).toMatchObject({
          prompt: scenario,
          settings: run.attributes[agentAttributes.settings],
          launch: run.attributes[agentAttributes.launch],
        });
        const result = run.attributes[agentAttributes.result];
        const error = run.attributes[agentAttributes.error];
        if (typeof result === "string")
          expect(details).toMatchObject({ resultAvailable: true, result });
        if (typeof error === "string")
          expect(details).toMatchObject({ errorAvailable: true, error });
        const freshLaunch = z
          .object({ command: z.array(z.string()) })
          .parse(run.attributes[agentAttributes.launch]);
        const actorScrub = freshLaunch.command.findIndex((value) => value === "BL_ACTOR");
        expect(actorScrub).toBeGreaterThan(0);
        expect(freshLaunch.command[actorScrub - 1]).toBe("-u");
        expect(freshLaunch.command.some((value) => value.startsWith("BL_ACTOR="))).toBe(false);
        expect(run.attributes[agentAttributes.state]).toBe(
          scenario === "complete" ? "stopped" : "failed",
        );
        expect(run.attributes[agentAttributes.substatus]).toBe(
          scenario === "complete" ? "completed" : "execution",
        );
        if (name === "claude" && scenario === "truncated") {
          expect(run.attributes[agentAttributes.result]).toBeUndefined();
          expect(error).toMatch(/^Malformed claude output: exit 0: SyntaxError:/u);
        } else {
          expect(run.attributes[agentAttributes.result]).toBe(
            name === "pi" ? "first\n\nsecond" : "answer",
          );
        }
        if (scenario === "truncated" && name !== "claude") {
          expect(run.attributes[agentAttributes.sessionConfirmed]).toBe(true);
          expect(run.attributes[agentAttributes.error]).toContain("JSONL");
        }
        if (scenario === "no-session")
          expect(run.attributes[agentAttributes.error]).toContain(
            name === "codex" ? "no thread id" : "no session id",
          );
        if (scenario === "complete") {
          const resumed = idRun.parse(
            await host.bl("providers", "agent", {
              command: "resume",
              id: run.id,
              prompt: "complete",
            }),
          );
          const continuation = await settled(resumed.id);
          const resumedIdentity = z.string().parse(run.attributes[agentAttributes.identity]);
          const resumedLaunch = z
            .object({ command: z.array(z.string()) })
            .parse(continuation.attributes[agentAttributes.launch]);
          expect(resumedLaunch.command).toContain(`BL_ACTOR=${resumedIdentity}`);
          expect(continuation.attributes[agentAttributes.state]).toBe("stopped");
          expect(continuation.attributes[agentAttributes.sessionId]).toBe(
            run.attributes[agentAttributes.sessionId],
          );
        }
      }
    }
    // Each provider owns its own sessions; don't stack their settlement polling intervals.
    const outcomes = await Promise.allSettled(
      ["codex", "pi", "claude"].map((name) => verifyProvider(name)),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure !== undefined)
      throw new Error("Native provider scenario failed", { cause: failure.reason });
    await verifyResumedRetryIdentity();
  } finally {
    await host.close();
  }
}, 60000);

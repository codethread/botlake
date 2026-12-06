/** `botlake lake eval`: run trusted JavaScript in a caller-side Bun process against a running lake. */
/* oxlint-disable import/max-dependencies -- the composition root for one evaluator run. */
import { randomInt } from "node:crypto";
import { closeSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import * as Effect from "effect/Effect";

import { canonical, fileFailure } from "../adapters/go-path.ts";
import { nativeJobs } from "../adapters/jobs.ts";
import { loadNative } from "../adapters/native.ts";
import { type Ending, runEvaluator } from "../application/evaluation.ts";
import { runtimeScriptCandidates, runtimeScriptUnavailable } from "../domain/lake/workspace.ts";
import { encodeValue } from "../domain/wire/encode.ts";
import { Jobs, type JobExit, type JobSpec } from "../ports/jobs.ts";
import { resolveLake, socketPath } from "./client.ts";
import { parseFlags } from "./flags.ts";
import { helpText, writeHelp } from "./help.ts";
import { jsonFailure, printJsonResult, readStrictReply, replyFailure } from "./output.ts";
import { callerCwd } from "./workspace.ts";

export async function evaluate(args: string[]): Promise<void> {
  const { values, rest, help } = (() => {
    try {
      return parseFlags(args, { workspace: "string", cwd: "string", timeout: "string" });
    } catch (error) {
      throw jsonFailure(error);
    }
  })();
  if (help) {
    writeHelp("lake eval");
    return;
  }
  try {
    await run(rest, values);
  } catch (error) {
    throw jsonFailure(error);
  }
}

async function run(
  rest: string[],
  flags: { workspace?: string; cwd?: string; timeout?: string },
): Promise<void> {
  const [code] = rest;
  if (code === undefined || rest.length !== 1) throw new Error(helpText("lake eval"));
  const native = loadNative();
  const timeoutMs = native.timeoutMs(flags.timeout ?? "30s");
  const cwd =
    flags.cwd === undefined || flags.cwd === "" ? callerCwd() : canonical(flags.cwd, callerCwd());
  const selected =
    flags.workspace === undefined || flags.workspace === ""
      ? native.defaultWorkspace(cwd, process.env["BL_WORKSPACE"] ?? "")
      : flags.workspace;
  const { source, filename } = await readSource(code, cwd);

  const workspace = await resolveLake(selected, cwd);
  const script = runtimeScript(workspace);
  const socket = resolve(socketPath());

  // Held until the command returns, as Go holds its signal context: a signal never kills this
  // client while its evaluator's group may still be alive.
  const interrupt = Promise.withResolvers<number>();
  const onSignal = () => {
    interrupt.resolve(performance.now());
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const deadlineAt = performance.now() + timeoutMs;
    const input = encodeValue({
      socket,
      workspace,
      cwd,
      source,
      filename,
      deadline: Date.now() + timeoutMs,
    });
    // A separate result descriptor keeps arbitrary script stdout out of the JSON output.
    const resultPath = join(tmpdir(), `botlake-eval-${randomInt(2 ** 32)}`);
    const resultFd = openSync(resultPath, "wx+", 0o600);
    try {
      const spec: JobSpec = {
        argv: ["bun", script],
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        cwd,
        stdin: input,
        timeoutMs: Math.max(0, Math.ceil(deadlineAt - performance.now())),
        fds: [
          { source: 2, target: 1 },
          { source: 2, target: 2 },
          { source: resultFd, target: 3 },
        ],
      };
      const ended = await Effect.runPromise(
        runEvaluator(spec, deadlineAt, interrupt.promise).pipe(
          Effect.provideService(
            Jobs,
            nativeJobs(() => native),
          ),
        ),
      );
      render(ended, readFileSync(resultPath));
    } finally {
      closeSync(resultFd);
      rmSync(resultPath, { force: true });
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function render(ended: Ending, raw: Uint8Array): void {
  if (ended.kind === "deadline")
    throw new Error("eval deadline exceeded; completed operations are not rolled back");
  if (ended.kind === "interrupt")
    throw new Error("eval interrupted; completed operations are not rolled back");
  const failure = ended.kind === "failed" ? ended.error : exitFailure(ended.exit);
  if (raw.length === 0) {
    if (failure !== undefined) throw failure;
    throw new Error("eval exited without a result; use return instead of process.exit");
  }
  const frame = readStrictReply(raw);
  if (!frame.ok) throw replyFailure(frame.error);
  if (failure !== undefined) throw failure;
  printJsonResult(frame.result);
}

/** Go's `*exec.ExitError` text for an unsuccessful leader. */
function exitFailure({ code, signal }: JobExit): Error | undefined {
  if (signal !== undefined && signal !== null) return new Error(`signal: ${signal}`);
  return code === 0 ? undefined : new Error(`exit status ${code}`);
}

async function readSource(code: string, cwd: string) {
  if (code === "-") return { source: await Bun.stdin.text(), filename: "botlake-lake-eval.js" };
  if (!code.startsWith("@")) return { source: code, filename: "botlake-lake-eval.js" };
  const name = code.slice(1);
  const filename = isAbsolute(name) ? name : join(cwd, name);
  try {
    return { source: new TextDecoder().decode(readFileSync(filename)), filename };
  } catch (error) {
    throw fileFailure(error, "open", filename);
  }
}

/** Go's `lakeRuntimeScript`: the first candidate that exists; any other stat failure is reported. */
function runtimeScript(workspace: string): string {
  for (const candidate of runtimeScriptCandidates(workspace, "eval")) {
    try {
      if (statSync(candidate, { throwIfNoEntry: false }) !== undefined) return candidate;
    } catch (error) {
      throw fileFailure(error, "stat", candidate);
    }
  }
  throw new Error(runtimeScriptUnavailable("eval"));
}

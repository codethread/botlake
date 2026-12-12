import { test, expect } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { requestLine, system } from "./fixtures/system.ts";

const fact = z.compile(
  z.object({
    handle: z.string(),
    owner: z.string(),
    key: z.string(),
    phase: z.string(),
    output: z.object({ stdout_ref: z.string(), stderr_ref: z.string() }),
    exit: z.object({ code: z.number() }).optional(),
    cancellation: z
      .object({ stop: z.string(), observed_exit: z.object({ code: z.number() }).optional() })
      .optional(),
    launch_failure: z.object({ message: z.string() }).optional(),
  }),
);
const text = z.compile(z.string());

const processExtension = `import {defineOp} from "@botlake/core";import {z} from "zod";
const text=z.compile(z.string());const argv=z.compile(z.array(z.string()));
export default {name:"custody",activate(ctx){ctx.register(defineOp({name:"process",input:z.compile(z.object({command:z.enum(["launch","get","list","cancel","ack"]),owner:z.string(),key:z.string(),handle:z.string().optional(),argv:z.array(z.string()).optional()})),output:z.compile(z.json()),cli:{description:"process custody"},async handler(input){
  switch(input.command){
    case "launch":return await ctx.processes.launch({owner:input.owner,key:input.key,command:argv.parse(input.argv)});
    case "list":return await ctx.processes.listOwned(input.owner);
    case "get":return await ctx.processes.get(text.parse(input.handle));
    case "cancel":return await ctx.processes.cancel(text.parse(input.handle),input.owner,input.key);
    case "ack":await ctx.processes.acknowledge(text.parse(input.handle),input.owner,input.key);return null;
  }
}}));}};`;

test("process custody fences owners and keys, retains terminal evidence, and prevents relaunch after acknowledgement", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("custody", ["./processes.ts"]);
    await Bun.write(join(workspace, "processes.ts"), processExtension);
    await host.botlake(["lake", "start", "--workspace", workspace]);

    const pipe = join(host.dir, "release");
    expect(await Bun.spawn(["mkfifo", pipe]).exited).toBe(0);
    const owner = { owner: "one", key: "task" };
    const launch = {
      ...owner,
      command: "launch",
      argv: ["sh", "-c", 'read line < "$1"; printf "retained output"', "sh", pipe],
    };
    const first = fact.parse(await host.bl("custody", "process", launch));
    expect(fact.parse(await host.bl("custody", "process", launch)).handle).toBe(first.handle);

    expect(
      await host.bl("custody", "process", { ...launch, argv: ["sh", "-c", "exit 1"] }, false),
    ).toContain("different launch spec");
    const selected = { ...owner, handle: first.handle };
    expect(await host.bl("custody", "process", { ...selected, command: "ack" }, false)).toContain(
      "not terminal",
    );
    expect(
      await host.bl("custody", "process", { ...selected, command: "cancel", owner: "two" }, false),
    ).toContain("different owner");
    expect(
      await host.bl("custody", "process", { ...selected, command: "cancel", key: "other" }, false),
    ).toContain("key mismatch");
    expect(
      await host.bl("custody", "process", { ...owner, command: "list", owner: "two" }),
    ).toEqual([]);

    expect(await Bun.spawn(["sh", "-c", 'printf "release\\n" > "$1"', "sh", pipe]).exited).toBe(0);
    let terminal = first;
    for (let attempt = 0; attempt < 100 && terminal.phase !== "terminal"; attempt++)
      terminal = fact.parse(await host.bl("custody", "process", { ...selected, command: "get" }));
    expect(terminal.phase).toBe("terminal");
    expect(terminal.exit?.code).toBe(0);
    expect(terminal.cancellation).toBeUndefined();
    expect(await Bun.file(terminal.output.stdout_ref).text()).toBe("retained output");
    expect(
      await host.bl("custody", "process", { ...selected, command: "ack", owner: "two" }, false),
    ).toContain("different owner");
    expect(
      await host.bl("custody", "process", { ...selected, command: "ack", key: "other" }, false),
    ).toContain("key mismatch");
    expect(await host.bl("custody", "process", { ...selected, command: "ack" })).toBeNull();
    expect(await Bun.file(terminal.output.stdout_ref).exists()).toBe(false);
    expect(await host.bl("custody", "process", { ...owner, command: "list" })).toEqual([]);
    expect(await host.bl("custody", "process", { ...selected, command: "get" }, false)).toContain(
      "unknown custody handle",
    );
    expect(await host.bl("custody", "process", launch, false)).toContain("already acknowledged");

    const missing = fact.parse(
      await host.bl("custody", "process", {
        ...launch,
        key: "missing",
        argv: [join(host.dir, "missing-command")],
      }),
    );
    expect(missing.phase).toBe("terminal");
    expect(missing.launch_failure?.message).toBeString();
    expect(missing.exit).toBeUndefined();

    const cancellable = fact.parse(
      await host.bl("custody", "process", { ...launch, key: "cancel" }),
    );
    const cancel = { ...owner, command: "cancel", key: "cancel", handle: cancellable.handle };
    const cancelled = fact.parse(await host.bl("custody", "process", cancel));
    expect(cancelled.phase).toBe("terminal");
    expect(["graceful", "forced"]).toContain(text.parse(cancelled.cancellation?.stop));
    expect(cancelled.cancellation?.observed_exit?.code).toBeNumber();
    expect(fact.parse(await host.bl("custody", "process", cancel))).toEqual(cancelled);
  } finally {
    await host.close();
  }
}, 60000);

test("custody retains the same live process across lake restarts while a sibling stream stays connected", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("custody-owner", ["./processes.ts"]);
    const other = await host.workspace("custody-other", []);
    const sibling = await host.workspace("custody-sibling", ["@botlake/extension-batteries"]);
    await Bun.write(join(workspace, "processes.ts"), processExtension);
    for (const path of [workspace, other, sibling]) {
      await host.botlake(["lake", "start", "--workspace", path]);
    }

    const stream = Bun.spawn(
      [host.blBin, "--workspace", sibling, "events", "stream", "--event", "nodes.changed"],
      {
        cwd: host.dir,
        env: host.env,
        stdout: "pipe",
        stderr: "inherit",
        signal: AbortSignal.timeout(30_000),
        killSignal: "SIGKILL",
      },
    );
    try {
      const events = jsonLines(stream.stdout);
      expect(await events.next()).toEqual({
        done: false,
        value: { type: "ready", events: ["nodes.changed"] },
      });

      const stages = ["own-restart", "other-restart", "failed-restart", "stopped"];
      const active = { owner: "continuity", key: "one" };
      const launched = fact.parse(
        await host.bl(workspace, "process", {
          ...active,
          command: "launch",
          argv: [
            "sh",
            "-c",
            `printf '%s\\n' "$$"
budget=600
for gate; do
  while [ ! -f "$gate" ]; do
    [ "$budget" -gt 0 ] || exit 1
    budget=$((budget - 1)); sleep 0.05
  done
  printf '%s %s\\n' "\${gate##*/}" "$$"
done`,
            "sh",
            ...stages.map((stage) => join(host.dir, stage)),
          ],
        }),
      );
      const getThroughLake = async () =>
        fact.parse(
          await host.bl(workspace, "process", {
            ...active,
            command: "get",
            handle: launched.handle,
          }),
        );
      const before = await until(getThroughLake, (record) => record.phase !== "starting");
      expect(before.phase).toBe("running");
      const stdout = Bun.file(before.output.stdout_ref);
      let output = await until(
        () => stdout.text(),
        (value) => value.endsWith("\n"),
      );
      const pid = z.coerce.number().int().positive().parse(output.trim());
      expect(output).toBe(`${pid}\n`);
      const path = await realpath(workspace);
      // The custody protocol is still available by workspace path without a published lake.
      const getFromSupervisor = async () => {
        const reply = await host.wire(
          requestLine({
            protocol_version: 1,
            request_id: crypto.randomUUID(),
            operation: "process.get",
            workspace: path,
            payload: { handle: before.handle },
          }),
        );
        return z.object({ ok: z.literal(true), result: fact }).parse(JSON.parse(reply)).result;
      };
      const check = async (stage: string, record: z.infer<typeof fact>) => {
        expect(record).toEqual(before);
        expect(await host.botlake(["status"])).toHaveProperty("activeProcesses", {
          [path]: [{ ...active, handle: before.handle }],
        });
        expect(await stdout.text()).toBe(output);
        // Have the same child write after each transition, not just leave behind old output.
        await Bun.write(join(host.dir, stage), "");
        output += `${stage} ${pid}\n`;
        expect(
          await until(
            () => stdout.text(),
            (value) => value.length >= output.length,
          ),
        ).toBe(output);
        const { id } = z
          .object({ id: z.string() })
          .parse(await host.bl(sibling, "node", { command: "add", title: stage }));
        expect(await events.next()).toMatchObject({
          done: false,
          value: { type: "event", event: "nodes.changed", data: { ids: [id] } },
        });
      };

      const restart = async (target: string) => {
        const status = ["lake", "status", "--workspace", target];
        const worker = z.object({ pid: z.number() });
        const previous = worker.parse(await host.botlake(status));
        await host.botlake(["lake", "restart", "--workspace", target]);
        expect(worker.parse(await host.botlake(status)).pid).not.toBe(previous.pid);
      };
      await restart(workspace);
      await check("own-restart", await getThroughLake());
      await restart(other);
      await check("other-restart", await getThroughLake());

      const configPath = join(workspace, ".botlake/lake.ts");
      const config = await Bun.file(configPath).text();
      await Bun.write(configPath, 'throw new Error("custody-replacement-failed");');
      expect(await host.botlake(["lake", "restart", "--workspace", workspace], false)).toContain(
        "custody-replacement-failed",
      );
      const lakeStatus = ["lake", "status", "--workspace", workspace];
      expect(await host.botlake(lakeStatus, false)).toContain("unknown workspace");
      await check("failed-restart", await getFromSupervisor());

      await Bun.write(configPath, config);
      await host.botlake(["lake", "start", "--workspace", workspace]);
      expect(await getThroughLake()).toEqual(before);
      await host.botlake(["lake", "stop", "--workspace", workspace]);
      expect(await host.botlake(lakeStatus, false)).toContain("unknown workspace");
      await check("stopped", await getFromSupervisor());

      const terminal = await until(getFromSupervisor, (record) => record.phase === "terminal");
      expect(terminal).toEqual({ ...before, phase: "terminal", exit: { code: 0 } });
      expect(await stdout.text()).toBe(output);
      expect(await host.botlake(["status"])).toHaveProperty("activeProcesses", {});
    } finally {
      stream.kill("SIGKILL");
      await stream.exited;
    }
  } finally {
    await host.close();
  }
}, 60000);

/** Polling bound: a generous upper limit that names the last value seen, not a speed claim. */
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const limitMs = 30_000;
  const deadline = performance.now() + limitMs;
  let value = await read();
  while (!ready(value)) {
    if (performance.now() > deadline)
      throw new Error(`Not ready after ${limitMs} ms; last value ${JSON.stringify(value)}`);
    await Bun.sleep(20);
    value = await read();
  }
  return value;
}

async function* jsonLines(stream: ReadableStream<Uint8Array>): AsyncGenerator {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      yield JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  }
}

test("supervisor environment changes reach new managed processes without restarting the lake", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("live-env", ["./probe.ts"]);
    await Bun.write(
      join(workspace, "probe.ts"),
      `import { defineOp } from "@botlake/core";
import { z } from "zod";

export default {
  name: "probe",
  activate(ctx) {
    ctx.register(defineOp({
      name: "probe",
      input: z.compile(z.object({ key: z.string(), handle: z.string().optional(), command: z.array(z.string()) })),
      output: z.compile(z.json()),
      cli: { description: "Check the managed process environment" },
      handler(input) {
        return input.handle === undefined
          ? ctx.processes.launch({ owner: "probe", key: input.key, command: input.command })
          : ctx.processes.get(input.handle);
      },
    }));
  },
};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const status = ["lake", "status", "--workspace", workspace];
    const initialLake = await host.botlake(status);
    const initialSupervisor = await host.botlake(["status"]);
    const name = "BOTLAKE_TEST_LIVE_ENV";
    const add = ["env", "add"];
    const remove = ["env", "remove"];
    const command = ["sh", "-c", 'printf "[%s]" "${BOTLAKE_TEST_LIVE_ENV-unset}"'];
    const probe = async (key: string): Promise<string> => {
      let row = fact.parse(await host.bl("live-env", "probe", { key, command }));
      for (let attempt = 0; attempt < 100 && row.phase !== "terminal"; attempt++) {
        row = fact.parse(await host.bl("live-env", "probe", { key, command, handle: row.handle }));
      }
      expect(row.exit?.code).toBe(0);
      return Bun.file(row.output.stdout_ref).text();
    };

    expect(await host.botlake([...add, "=invalid"], false)).toContain("name must be nonempty");
    expect(await host.botlake([...remove, `${name}=invalid`], false)).toContain("variable name");
    expect(await host.botlake([...add, `${name}=value with spaces=and equals`])).toEqual({
      action: "add",
      name,
    });
    expect(await probe("added")).toBe("[value with spaces=and equals]");
    expect(await host.botlake([...add, `${name}=`])).toEqual({ action: "add", name });
    expect(await probe("empty")).toBe("[]");
    expect(await host.botlake([...remove, name])).toEqual({ action: "remove", name });
    expect(await probe("removed")).toBe("[unset]");
    expect(await host.botlake([...remove, name])).toEqual({ action: "remove", name });
    expect(await host.botlake(status)).toEqual(initialLake);
    const pid = z.object({ pid: z.number() });
    expect(pid.parse(await host.botlake(["status"]))).toEqual(pid.parse(initialSupervisor));
  } finally {
    await host.close();
  }
}, 60000);

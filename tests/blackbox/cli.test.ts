import { test, expect } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { fixtureEnv } from "../../cli/botlake/test/fixtures/home.ts";
import { builtCli, executables } from "./fixtures/executables.ts";
import { install, requestLine, system } from "./fixtures/system.ts";

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface TerminalResult {
  code: number;
  output: string;
}

const idResult = z.compile(z.object({ id: z.string() }));
const cliVersion = z.compile(
  z.object({
    cli_version: z.string(),
    cli_build_id: z.string(),
    protocol_version: z.number(),
  }),
);

test("botlake controls lakes and evaluates scripts while bl commits structured nodes", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("nodes", [
      "@botlake/extension-batteries",
      "./caller.ts",
    ]);
    await Bun.write(
      join(workspace, "caller.ts"),
      `import {defineOp} from "@botlake/core";import {z} from "zod";
export default {name:"caller",activate(ctx){ctx.register(defineOp({name:"caller",input:z.compile(z.object({})),output:z.compile(z.json()),handler:(_input,_ctx,invocation)=>({identity:invocation.identity,actor:ctx.env.bl.BL_ACTOR??null,startupActor:ctx.env.lake.BL_ACTOR??null})}));}};`,
    );
    const started = await runCli(
      host,
      ["lake", "start", "--workspace", workspace],
      "",
      { BL_ACTOR: "lake-startup" },
      host.botlakeBin,
    );
    expect(started.code).toBe(0);

    // A nonempty argv value reaches Graph.add, which rejects it after trimming.
    const invalid = await runCli(host, ["--workspace", "nodes", "node", "add", "   "], "", {
      BL_ERROR_FORMAT: "json",
    });
    expect(invalid).toMatchObject({ code: 1, stdout: "" });
    expect(JSON.parse(invalid.stderr)).toMatchObject({ code: "runtime", details: null });

    const committed = z
      .compile(
        z.object({
          refs: z.object({ root: z.string(), child: z.string() }),
          changes: z.array(z.object({ kind: z.enum(["node", "edge"]) })),
        }),
      )
      .parse(
        await host.bl("nodes", "batch", {
          nodes: [
            { ref: "root", title: "Root", attributes: { kind: "root" } },
            { ref: "child", title: "Child" },
          ],
          edges: [{ op: "upsert", from: "root", to: "child", relation: "parent-of" }],
        }),
      );

    expect(committed.changes.map(({ kind }) => kind)).toEqual(["node", "node", "edge"]);
    const subgraph = z
      .compile(
        z.object({
          nodes: z.array(z.object({ id: z.string() })),
          edges: z.array(
            z.object({ from_id: z.string(), to_id: z.string(), relation: z.string() }),
          ),
        }),
      )
      .parse(await host.bl("nodes", "node", { command: "subgraph", id: committed.refs.root }));
    expect(subgraph.nodes.map(({ id }) => id).toSorted()).toEqual(
      [committed.refs.root, committed.refs.child].toSorted(),
    );
    expect(subgraph.edges).toEqual([
      { from_id: committed.refs.root, to_id: committed.refs.child, relation: "parent-of" },
    ]);

    const evaluated = await runCli(
      host,
      [
        "lake",
        "eval",
        "--workspace",
        "nodes",
        'console.log("diagnostic"); return await api.call("node", {command:"list",where:q.eq(q.attr("kind"),"root")});',
      ],
      "",
      {},
      host.botlakeBin,
    );
    expect(evaluated.code).toBe(0);
    expect(evaluated.stderr).toContain("diagnostic");
    expect(JSON.parse(evaluated.stdout)).toMatchObject({ nodes: [{ id: committed.refs.root }] });
    const evalCaller = await runCli(
      host,
      [
        "lake",
        "eval",
        "--workspace",
        "nodes",
        'return {forwarded:await api.call("caller",{}),explicit:await api.call("caller",{},{identity:"programmatic"})};',
      ],
      "",
      { BL_ACTOR: "eval-environment" },
      host.botlakeBin,
    );
    expect(JSON.parse(evalCaller.stdout)).toEqual({
      forwarded: {
        identity: "eval-environment",
        actor: "eval-environment",
        startupActor: "lake-startup",
      },
      explicit: {
        identity: "programmatic",
        actor: "eval-environment",
        startupActor: "lake-startup",
      },
    });
    const evalIdentityFlag = await runCli(
      host,
      ["lake", "eval", "--workspace", "nodes", "--identity", "invalid", "return null;"],
      "",
      {},
      host.botlakeBin,
    );
    expect(evalIdentityFlag.code).toBe(1);
    expect(evalIdentityFlag.stderr).toContain("Unrecognized flag: --identity");
    const rejected = await runCli(host, ["--workspace", "nodes", "--json", "eval", "return 1;"]);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(JSON.parse(rejected.stderr)).toMatchObject({ code: "not-found" });

    await host.botlake(["lake", "restart", "--workspace", workspace]);
    expect(
      await host.bl("nodes", "node", { command: "show", id: committed.refs.child }),
    ).toMatchObject({
      title: "Child",
    });
  } finally {
    await host.close();
  }
}, 60000);

test("bl node set-attributes replaces whole values, preserves nulls and rejects stale writes", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("attributes", ["@botlake/extension-batteries"]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const node = ["--workspace", workspace, "--json", "node"];
    const { id } = idResult.parse(
      await host.bl(workspace, "node", {
        command: "add",
        title: "Document",
        attributes: { document: { obsolete: true, nested: { old: true } }, unrelated: "retained" },
      }),
    );
    const values = {
      document: { nested: { answer: null }, array: [null, { value: null }] },
      nullable: null,
    };
    const set = [...node, "set-attributes", id, "--expected-revision", "1", "--attributes"];
    await host.cli([...set, JSON.stringify(values)]);
    const stale = await host.cli([...set, '{"unrelated":"overwritten"}'], false);
    expect(JSON.parse(z.string().parse(stale))).toMatchObject({ code: "stale" });

    const attributes = async () =>
      z.object({ attributes: z.json() }).parse(await host.cli([...node, "show", id])).attributes;
    expect(await attributes()).toEqual({ ...values, unrelated: "retained" });
    await host.cli([
      ...node,
      "update",
      id,
      "--attributes",
      '{"document":{"nested":{"answer":null,"added":true}}}',
    ]);
    await host.botlake(["lake", "restart", "--workspace", workspace]);
    expect(await attributes()).toEqual({
      document: { nested: { added: true }, array: [null, { value: null }] },
      nullable: null,
      unrelated: "retained",
    });
  } finally {
    await host.close();
  }
}, 60_000);

test("bl await node-closed matches only the requested node", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("closure", ["@botlake/extension-batteries"]);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const cli = (...args: string[]) => host.cli(["--workspace", workspace, ...args]);
    const { id } = idResult.parse(await cli("node", "add", "Watched"));
    await cli("node", "add", "Other", "--state", "closed");
    const probe = () =>
      cli(
        "await",
        "--query",
        "node-closed",
        "--params",
        JSON.stringify({ id }),
        "--min-count",
        "1",
        "--timeout-secs",
        "0",
      );
    expect(await probe()).toMatchObject({ reason: "timeout", count: 0 });
    await cli("node", "update", id, "--state", "closed");
    expect(await probe()).toMatchObject({ reason: "satisfied", count: 1 });
  } finally {
    await host.close();
  }
}, 60_000);

test("bl preserves payloads, caller-relative files and literal arguments", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("cli", [
      "@botlake/extension-batteries",
      "./commands.ts",
    ]);
    await Bun.write(
      join(workspace, "commands.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"commands",activate(ctx){
  ctx.register(defineOp({name:"echo", input:z.compile(z.object({value:z.string()})), output:z.compile(z.string()),
    cli:{description:"echo",flags:{value:{type:"string"}},positionals:[{name:"value",type:"string",required:true}]},
    handler:input=>input.value}));
  ctx.register(defineOp({name:"scalar",input:z.compile(z.union([z.null(),z.literal(false),z.literal(0),z.literal("")])),
    output:z.compile(z.json()),cli:{description:"scalar"},handler:input=>input}));
  ctx.register(defineOp({name:"wait",input:z.compile(z.object({})),output:z.compile(z.string()),cli:{description:"wait"},
    handler:(_,ctx,request)=>new Promise((resolve,reject)=>{
      request.signal.addEventListener("abort",()=>reject(request.signal.reason),{once:true});
    })}));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    await Bun.write(join(host.dir, "message.txt"), "from caller");
    await Bun.write(
      join(host.dir, "payload.json"),
      JSON.stringify({ value: "from payload" }, null, 2),
    );
    expect(await host.cli(["--workspace=cli", "echo", "--value=@message.txt"])).toBe("from caller");
    expect(await host.cli(["--workspace", "cli", "--input=@payload.json", "echo"])).toBe(
      "from payload",
    );
    for (const value of ["--workspace", "--timeout"]) {
      expect(await host.cli(["--workspace", "cli", "echo", "--", value])).toBe(value);
    }
    for (const value of [null, false, 0, ""]) {
      expect(await host.bl("cli", "scalar", value)).toBe(value);
    }
    expect(await host.cli(["--workspace", "cli", "--timeout=1ms", "wait"], false)).toContain(
      "deadline",
    );

    // Released admins send null for requests without arguments; current ones omit it.
    const hostStatus = await host.botlake(["host-status"]);
    expect(hostStatus).toMatchObject({ members: 1 });
    for (const options of [{}, { payload: null }]) {
      expect(
        JSON.parse(
          await host.wire(
            requestLine({
              protocol_version: 1,
              request_id: "host-status",
              operation: "host-status",
              ...options,
            }),
          ),
        ),
      ).toEqual({ ok: true, result: hostStatus });
    }

    // Invoke, unlike an optionless admin operation, requires an object payload.
    const invalid: unknown = JSON.parse(
      await host.wire(
        requestLine({
          protocol_version: 1,
          request_id: "invalid-invoke",
          operation: "invoke",
          workspace: "cli",
          payload: null,
        }),
      ),
    );
    expect(invalid).toEqual({
      ok: false,
      error: { type: "error", code: "botlake", message: "invoke payload must be an object" },
    });
    expect(await host.bl("cli", "echo", { value: "still running" })).toBe("still running");
    const root = idResult.parse(await host.cli(["--workspace", "cli", "node", "add", "Root"]));
    const child = idResult.parse(
      await host.cli(["--workspace", "cli", "node", "add", "Dependency"]),
    );
    await host.cli(["--workspace", "cli", "edge", "add", root.id, child.id, "depends-on"]);
    expect(
      z
        .compile(z.object({ nodes: z.array(z.object({ id: z.string() })) }))
        .parse(
          await host.cli([
            "--workspace",
            "cli",
            "node",
            "subgraph",
            root.id,
            "--relation",
            "depends-on",
          ]),
        )
        .nodes.map((entry) => entry.id)
        .toSorted(),
    ).toEqual([root.id, child.id].toSorted());
    const shippedHelp = await runTerminal(host, ["--workspace", "cli", "prime", "node"]);
    expect(shippedHelp.code).toBe(0);
    expect(shippedHelp.output).toContain("Select with named queries");
  } finally {
    await host.close();
  }
}, 60000);

test("selected local priming configuration appends static operation guidance", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("priming", ["./priming.ts", "./operations.ts"]);
    await Bun.write(
      join(workspace, "operations.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"operations",activate(ctx){
  for(const [name,primer] of [["author","Author guidance."],["addition",undefined],["both","Author guidance."],["neither",undefined]])
    ctx.register(defineOp({name,input:z.compile(z.object({})),output:z.compile(z.null()),cli:{description:name},primer,handler:()=>null}));
}};`,
    );
    await Bun.write(
      join(workspace, "priming.ts"),
      `import {priming} from "@botlake/core";
export default priming({addition:"Addition guidance.",both:"  Addition guidance.  "});`,
    );

    await host.botlake(["lake", "start", "--workspace", workspace]);
    for (const [operation, expected] of [
      ["author", "Author guidance."],
      ["addition", "Addition guidance."],
      ["both", "Author guidance.\n\nAddition guidance."],
      ["neither", "No runbook is declared for neither."],
    ])
      expect(await host.cli(["--workspace", "priming", "prime", operation ?? ""])).toEqual([
        { name: operation, path: [], primer: expected },
      ]);
  } finally {
    await host.close();
  }
}, 60000);

test(
  "declared bins build and execute locally with caller I/O, cwd, environment, arguments and TTY",
  exerciseBins,
  60000,
);

async function exerciseBins() {
  const host = await system();
  try {
    const workspace = await host.workspace("executables", ["./bins.ts"]);
    const executable = join(workspace, "probe");
    await Bun.write(
      join(workspace, "probe-source"),
      `#!/usr/bin/env bun
const tty = process.stdin.isTTY === true;
console.log(JSON.stringify({cwd:process.cwd(),input:tty?null:await Bun.stdin.text(),args:process.argv.slice(2),env:process.env.BIN_VALUE,tty,columns:process.stdout.columns??null}));
process.exit(Number(process.env.BIN_EXIT??0));
`,
    );
    await Bun.write(
      join(workspace, "bins.ts"),
      `export default {name:"bins-fixture",activate(ctx){
      ctx.bin("probe",{description:"Inspect the caller",exec:{path:${JSON.stringify(executable)},env:{BIN_VALUE:"declared"}},build:{argv:["sh","-c","cp probe-source probe && chmod +x probe"],cwd:${JSON.stringify(workspace)}}});
      ctx.bin("cat",{description:"Copy stdin",exec:{command:"cat"}});
      ctx.bin("missing",{description:"Missing executable",exec:{command:"botlake-missing-command"}});
      ctx.bin("failed-build",{description:"Failed build",exec:{path:${JSON.stringify(join(workspace, "missing"))}},build:{argv:["sh","-c","exit 9"],cwd:${JSON.stringify(workspace)}}});
    }};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(
      await host.botlake(["bin", "run", "--workspace", "executables", "probe"], false),
    ).toContain("not built");
    expect(
      await host.botlake(["bin", "build", "--workspace", "executables", "probe"]),
    ).toMatchObject({
      exit: 0,
    });
    const args = ["--workspace", "literal", "@not-a-file", ":stdin", "--", "", "--help"];
    // Flags can follow NAME; after the first -- they stay literal.
    const runArgs = ["probe", "--workspace", "executables", "--", ...args];
    const child = Bun.spawn([host.botlakeBin, "bin", "run", ...runArgs], {
      cwd: host.dir,
      env: { ...host.env, BIN_VALUE: "caller", BIN_EXIT: "7" },
      stdin: new Blob(["raw stdin\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(7);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      cwd: await realpath(host.dir),
      input: "raw stdin\n",
      args,
      env: "declared",
      tty: false,
      columns: null,
    });
    const terminal = await runTerminal(
      host,
      ["bin", "run", "--workspace", "executables", "probe"],
      true,
      host.botlakeBin,
    );
    expect(terminal.code).toBe(0);
    expect(JSON.parse(terminal.output)).toMatchObject({ tty: true, columns: 64, input: null });
    const cat = Bun.spawn([host.botlakeBin, "bin", "run", "--workspace", "executables", "cat"], {
      cwd: host.dir,
      env: host.env,
      stdin: new Blob(["unquoted text\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await new Response(cat.stdout).text()).toBe("unquoted text\n");
    expect(await cat.exited).toBe(0);
    expect(
      await host.botlake(["bin", "build", "--workspace", "executables", "cat"], false),
    ).toContain("no build recipe");
    expect(
      await host.botlake(["bin", "build", "--workspace", "executables", "failed-build"], false),
    ).toContain("exit status 9");
    expect(
      await host.botlake(["bin", "run", "--workspace", "executables", "missing"], false),
    ).toContain("executable file not found");
    expect(
      await host.botlake(["bin", "run", "--workspace", "executables", "unknown"], false),
    ).toContain("Unknown bin");
  } finally {
    await host.close();
  }
}

test("Bun admin explains help and usage errors offline", async () => {
  const { botlake: admin } = executables(await builtCli());
  for (const path of [[], ["lake"], ["env"], ["bin"]]) {
    const help = runOffline(admin, [...path, "-h"]);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toMatch(/^DESCRIPTION$/mu);
    expect(help.stdout).toMatch(/^USAGE$/mu);
    expect(runOffline(admin, path)).toMatchObject({ code: 1, stdout: help.stdout });
  }
  const help = runOffline(admin, ["lake", "eval", "--help"]);
  expect(help).toMatchObject({ code: 0, stderr: "" });
  expect(help.stdout).toContain("botlake lake eval");
  expect(help.stdout).toMatch(/^FLAGS$/mu);
  const inspect = runOffline(admin, ["inspect", "--help"]);
  expect(inspect).toMatchObject({ code: 0, stderr: "" });
  expect(inspect.stdout).toContain("diagnostic snapshot");

  for (const [args, diagnostic] of [
    [["help", "start"], 'Unknown subcommand "help"'],
    [["lake", "help", "eval"], 'Unknown subcommand "help"'],
    [["lake", "status", "--bogus"], "Unrecognized flag: --bogus"],
    [["lake", "eval"], "Missing required argument: code"],
    [["bin", "run"], "Missing required argument: name"],
    [["lake", "start", "-workspace", "test"], "Unrecognized flag: -w"],
    [["lake", "start", "--install=TRUE"], "Invalid value for flag --install"],
    [["bin", "--workspace", "test", "list"], "Unrecognized flag: --workspace"],
  ] as const) {
    const result = runOffline(admin, args);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^USAGE$/mu);
    expect(result.stderr).toMatch(/^ERRORS?$/mu);
    expect(result.stderr).toContain(diagnostic);
  }
  for (const [args, message] of [
    [["lake", "eval", "--timeout", "0ms", "return 1;"], "invalid --timeout"],
    [["bin", "run", "--workspace", "offline", "probe"], "Botlake is unreachable"],
  ] as const) {
    const result = runOffline(admin, args);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    const diagnostic: unknown = expect.stringContaining(message);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "cli",
      type: "local",
      message: diagnostic,
    });
  }
  const binHelp = runOffline(admin, ["bin", "run", "probe", "--help"]);
  expect(binHelp).toMatchObject({ code: 0, stderr: "" });
  expect(binHelp.stdout).toContain("botlake bin run");
}, 60000);

test("lake start and restart report workspace selection failure without an audience warning", async () => {
  const { botlake: admin } = executables(await builtCli());
  const error = {
    code: "cli",
    details: null,
    message: "no Git worktree found; run git init or pass --workspace",
    type: "local",
  };
  for (const action of ["start", "restart"]) {
    const result = runOffline(admin, ["lake", action], {
      BL_AUDIENCE: "AFK",
      BL_ERROR_FORMAT: "json",
    });
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toMatch(/^[^\r\n]+\n$/u);
    expect(JSON.parse(result.stderr)).toEqual(error);
  }
}, 60000);

test("botlake --version works offline, even with a trailing argument", async () => {
  const { botlake: admin } = executables(await builtCli());
  const args = ["--version", "extra"];
  const version = runOffline(admin, ["--version"]);
  expect(version).toMatchObject({ code: 0, stderr: "" });
  expect(cliVersion.parse(JSON.parse(version.stdout)).protocol_version).toBe(1);
  expect(runOffline(admin, args)).toEqual(version);
}, 60000);

test("botlake and bl provide separate offline completions", async () => {
  const { botlake: admin, bl } = executables(await builtCli());
  for (const [shell, evalCompletion] of [
    ["zsh", "_botlake_lake_eval("],
    ["bash", "_botlake_lake_eval("],
    ["fish", "__fish_seen_subcommand_from lake; and __fish_seen_subcommand_from eval"],
    ["powershell", "['lake eval']"],
  ] as const) {
    const result = runOffline(admin, ["--completions", shell]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(evalCompletion);
    expect(result.stdout).toContain("--timeout");
    if (shell === "zsh") {
      expect(result.stdout).toContain("compdef _botlake botlake");
      expect(result.stdout).not.toContain("compdef _bl bl");
    }
  }
  expect(runOffline(admin, ["completions", "zsh"]).code).toBe(1);
  const dynamic = runOffline(bl, ["--completions", "zsh"]);
  expect(dynamic).toMatchObject({ code: 0, stderr: "" });
  expect(dynamic.stdout).toContain("compdef _bl bl");
  expect(dynamic.stdout).toContain("--identity=[Set caller identity (overrides BL_ACTOR)]");
  expect(dynamic.stdout).toContain(
    "for key in workspace cwd worktree-root git-common-dir identity",
  );
}, 60000);

function runOffline(
  binary: string,
  args: readonly string[],
  env: Record<string, string> = {},
): CliResult {
  // The fixture builds the binaries in a temporary directory outside the worktree.
  const cwd = dirname(binary);
  const result = Bun.spawnSync([binary, ...args], {
    cwd,
    env: fixtureEnv(join(cwd, "offline"), { HOME: cwd, ...env }),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("botlake init bootstraps Batteries without replacing selected configuration", async () => {
  const host = await system();
  try {
    const workspace = join(host.dir, "fresh-project");
    await mkdir(workspace);
    await install(
      workspace,
      Object.fromEntries(
        Object.entries(host.packages).filter(
          ([name]) => name === "@botlake/core" || name === "@botlake/extension-batteries",
        ),
      ),
    );
    const initialized = await runCli(
      host,
      ["init", "--workspace", workspace, "--name", "fresh"],
      "",
      {},
      host.botlakeBin,
    );
    expect(initialized.code).toBe(0);
    expect(JSON.parse(initialized.stdout)).toMatchObject({ created: true, name: "fresh" });
    expect(initialized.stderr).toContain("Root bun.lock found. Skipping installation");
    expect(initialized.stderr).toContain("No root bunfig.toml found; consider adding one");
    const config = Bun.file(join(workspace, ".botlake/package.json"));
    const coreArchive =
      "https://raw.githubusercontent.com/codethread/botlake/fd8044ef4d340b50d02120eff285136b5aea6ced/vendor/botlake-cutover/botlake-core-0.2.0.tgz";
    expect(await config.json()).toEqual({
      private: true,
      type: "module",
      dependencies: {
        "@botlake/core": coreArchive,
        "@botlake/extension-batteries": "0.2.0",
      },
      overrides: { "@botlake/core": coreArchive },
    });
    const lakeConfig = Bun.file(join(workspace, ".botlake/lake.ts"));
    expect(await lakeConfig.text()).toContain('export const lake = createLake({ name: "fresh"');
    expect(await Bun.file(join(workspace, ".botlake/.gitignore")).text()).toBe(
      "/node_modules/\n/world.db*\n",
    );
    expect(Bun.TOML.parse(await Bun.file(join(workspace, ".botlake/bunfig.toml")).text())).toEqual({
      install: {
        linker: "isolated",
        minimumReleaseAge: 604800,
        minimumReleaseAgeExcludes: ["@botlake/core", "@botlake/extension-batteries"],
      },
    });
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl("fresh", "node", { command: "add", title: "Ready to use" })).toMatchObject(
      {
        title: "Ready to use",
      },
    );
    expect(await host.cli(["--workspace", "fresh", "bins", "list"])).toMatchObject({ bins: [] });
    await host.botlake(["lake", "stop", "--workspace", "fresh"]);
    const selected = 'export const lake = {name:"renamed",extensions:[]};\n';
    await Bun.write(lakeConfig, selected);
    expect(await host.botlake(["init", "--workspace", workspace])).toMatchObject({
      created: false,
      name: "fresh-project",
    });
    expect(await lakeConfig.text()).toBe(selected);
    expect(
      await host.botlake(["init", "--workspace", workspace, "--name", "other"], false),
    ).toContain("already exists");
  } finally {
    await host.close();
  }
}, 60000);

test("stdin, named payloads, context flags and dry-run stay thin while operation flags remain opaque", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("payloads", ["./commands.ts"]);
    await Bun.write(
      join(workspace, "commands.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
export default {name:"payloads",activate(ctx){
  ctx.register(defineOp({name:"echo",input:z.compile(z.object({value:z.string()})),output:z.compile(z.string()),
    cli:{description:"Echo text",positionals:[{name:"value",type:"string",required:true}]},handler:input=>input.value}));
  ctx.register(defineOp({name:"json",input:z.compile(z.object({value:z.json()})),output:z.compile(z.json()),
    cli:{description:"JSON",flags:{value:{type:"json",required:true}}},handler:input=>input.value}));
  ctx.register(defineOp({name:"owned",input:z.compile(z.object({workspace:z.string(),timeout:z.string(),identity:z.string()})),output:z.compile(z.json()),
    cli:{description:"Extension-owned flags",flags:{workspace:{type:"string",required:true},timeout:{type:"string",required:true},identity:{type:"string",required:true}}},handler:input=>input}));
  ctx.register(defineOp({name:"context",input:z.compile(z.object({})),output:z.compile(z.json()),cli:{description:"Invocation context"},
    handler:(_,ctx,request)=>({cwd:request.cwd,root:request.worktreeRoot??null,common:request.gitCommonDir??null,identity:request.identity,actor:ctx.env.bl.BL_ACTOR??null,terminal:request.terminal})}));
}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const prefix = ["--workspace", "payloads"];
    expect(
      await runCli(host, [...prefix, "--stdin", "echo", ":stdin"], "line one\nline two\n"),
    ).toEqual({ code: 0, stdout: '"line one\\nline two\\n"\n', stderr: "" });
    expect(await runCli(host, [...prefix, "--stdin", "echo", ":stdin"])).toEqual({
      code: 0,
      stdout: '""\n',
      stderr: "",
    });
    await Bun.write(join(host.dir, "object.json"), '{"answer":42}');
    expect(
      await host.cli([
        ...prefix,
        "--payload",
        "body=object.json",
        "json",
        "--value",
        ":payload/body",
      ]),
    ).toEqual({ answer: 42 });
    const nested = await runCli(
      host,
      [...prefix, "--stdin", "json", "--value", '{"body":":stdin"}'],
      "raw text",
    );
    expect(JSON.parse(nested.stdout)).toEqual({ body: "raw text" });
    expect(
      await host.cli([
        ...prefix,
        "owned",
        "--workspace",
        "domain",
        "--timeout",
        "domain-time",
        "--identity",
        "domain-identity",
      ]),
    ).toEqual({ workspace: "domain", timeout: "domain-time", identity: "domain-identity" });
    expect(await host.cli([...prefix, "--identity", " explicit-caller ", "context"])).toMatchObject(
      {
        identity: "explicit-caller",
        actor: "fixture",
      },
    );
    expect(
      await host.cli([...prefix, "--input", "{}", "--identity", "json-caller", "context"]),
    ).toMatchObject({ identity: "json-caller", actor: "fixture" });
    expect(
      JSON.parse(
        (
          await runCli(host, [
            ...prefix,
            "--identity",
            "prime-caller",
            "--dry-run",
            "prime",
            "context",
          ])
        ).stdout,
      ),
    ).toMatchObject({ payload: { name: "prime", identity: "prime-caller", argv: ["context"] } });
    expect((await runCli(host, [...prefix, "--stdin", "echo", "unused"], "text")).stderr).toContain(
      "Unused payload",
    );
    expect((await runCli(host, [...prefix, "--stdin", "help"], "text")).stderr).toContain(
      "Unused payload",
    );
    expect(await host.cli([...prefix, "echo", ":payload/missing"], false)).toContain(
      "Missing payload",
    );
    expect(
      (
        await runCli(host, [
          ...prefix,
          "--stdin",
          "--payload",
          "stdin=object.json",
          "echo",
          ":stdin",
        ])
      ).stderr,
    ).toContain("duplicate payload slot");
    expect((await runCli(host, [...prefix, "--input", "-", "json"], '{"value":null}')).stdout).toBe(
      "null\n",
    );
    expect((await runCli(host, [...prefix, "--json", "--input", "{bad", "json"])).stderr).toContain(
      '"code":"cli"',
    );

    const nestedDir = join(workspace, "nested");
    await mkdir(nestedDir);
    const context = await host.cli([
      ...prefix,
      "--cwd",
      nestedDir,
      "--worktree-root",
      workspace,
      "--git-common-dir",
      join(workspace, ".git"),
      "context",
    ]);
    expect(context).toEqual({
      cwd: await realpath(nestedDir),
      root: workspace,
      common: join(workspace, ".git"),
      identity: "fixture",
      actor: "fixture",
      terminal: { isTTY: false, columns: null },
    });
    // Linked checkouts route to the main lake but retain their own caller coordinates.
    const common = join(workspace, ".git");
    const metadata = join(common, "worktrees", "topic");
    const linked = join(host.dir, "topic");
    await mkdir(metadata, { recursive: true });
    await mkdir(linked);
    await Bun.write(join(metadata, "HEAD"), "ref: refs/heads/topic\n");
    await Bun.write(join(metadata, "commondir"), "../..\n");
    await Bun.write(join(linked, ".git"), `gitdir: ${metadata}\n`);
    expect(await host.cli(["--cwd", linked, "context"])).toMatchObject({
      cwd: await realpath(linked),
      root: await realpath(linked),
      common: await realpath(common),
    });
    expect(await runCli(host, [...prefix, "context"], "", { BL_ACTOR: "  " })).toMatchObject({
      code: 0,
      stderr: "",
    });
    expect(
      JSON.parse((await runCli(host, [...prefix, "context"], "", { BL_ACTOR: "  " })).stdout),
    ).toMatchObject({ identity: null, actor: "  " });
    const terminalContext = await runTerminal(host, [...prefix, "--json", "context"]);
    expect(terminalContext.code).toBe(0);
    expect(JSON.parse(terminalContext.output)).toMatchObject({
      terminal: { isTTY: true, columns: 64 },
    });
    const dry = await runCli(
      host,
      ["--workspace", "not-running", "--stdin", "--dry-run", "echo", ":stdin"],
      "attached",
    );
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({
      request_id: "<dry-run>",
      operation: "invoke",
      workspace: "not-running",
      payload: { name: "echo", argv: [":stdin"], payloads: { stdin: "attached" }, is_tty: false },
    });
    const unavailable = fixtureEnv(join(host.dir, "absent"), {});
    expect((await runCli(host, ["--help"], "", unavailable)).stdout).toContain("--identity");
    expect((await runCli(host, ["--identity", "offline", "--help"], "", unavailable)).code).toBe(0);
    const blankIdentity = await runCli(
      host,
      ["--workspace", "not-running", "--identity", "  ", "help"],
      "",
      unavailable,
    );
    expect(blankIdentity.code).toBe(1);
    expect(blankIdentity.stderr).toContain("--identity must not be blank");
    expect((await runCli(host, ["--identity"], "", unavailable)).stderr).toContain(
      "flag needs an argument",
    );
    expect((await runCli(host, ["--help"], "", unavailable)).stdout).toContain("--stdin");
    expect(
      JSON.parse((await runCli(host, ["--json", "--help"], "", unavailable)).stdout),
    ).toContain("--stdin");
    expect((await runCli(host, [], "", unavailable)).code).toBe(0);
    const version = cliVersion.parse(
      JSON.parse((await runCli(host, ["--version"], "", unavailable)).stdout),
    );
    expect(version.cli_version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(version.protocol_version).toBe(1);
    expect(version.cli_build_id.length).toBeGreaterThan(0);
    const error = await runCli(host, [...prefix, "unknown"], "", {
      BL_ERROR_FORMAT: "json",
    });
    expect(error.code).toBe(1);
    expect(error.stdout).toBe("");
    expect(JSON.parse(error.stderr)).toMatchObject({ type: "error", code: "not-found" });
  } finally {
    await host.close();
  }
}, 60000);

test("bl prints extension text verbatim and forwards --json even in a terminal", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("render", ["./report.ts"]);
    await Bun.write(
      join(workspace, "report.ts"),
      `import { defineOp } from "@botlake/core";
import { z } from "zod";
export default {
  name: "report",
  activate(ctx) {
    ctx.register(defineOp({
      name: "report",
      input: z.compile(z.object({ text: z.boolean().optional() })),
      output: z.compile(z.json()),
      cli: { description: "Report item count", flags: { text: { type: "boolean" } } },
      handler({ text }, _ctx, invocation) {
        if (invocation.output.format !== "json" && (text || invocation.terminal.isTTY))
          return invocation.output.text("Ready\\n2 items");
        return { count: 2 };
      },
    }));
  },
};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const prefix = ["--workspace", workspace];
    const output = "Ready\n2 items\n";
    expect(await runTerminal(host, [...prefix, "report"])).toEqual({ code: 0, output });
    const json = await runTerminal(host, [...prefix, "--json", "report"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.output)).toEqual({ count: 2 });
    // A terminal also prints ordinary strings unquoted. A pipe distinguishes marked text.
    expect(await runCli(host, [...prefix, "report", "--text"])).toEqual({
      code: 0,
      stdout: output,
      stderr: "",
    });
    expect(await host.cli([...prefix, "report"])).toEqual({ count: 2 });
  } finally {
    await host.close();
  }
}, 60_000);

test("nested discovery renders for real terminals and stays machine-readable when piped or explicitly requested", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("help", [
      "@botlake/extension-batteries",
      "./commands.ts",
    ]);
    await Bun.write(
      join(workspace, "commands.ts"),
      `import {defineOp} from "@botlake/core";
import {z} from "zod";
const input=z.compile(z.object({area:z.literal("bundle"),action:z.literal("collect"),count:z.number().int().positive(),ids:z.array(z.string()),tag:z.array(z.string()).default([])}));
const output=z.compile(z.json());
export default {name:"help",activate(ctx){ctx.register(defineOp({name:"nested",input,output,jsonSchema:{input,output},
  about:"Collect explicitly selected items into a bundle.",primer:"Choose items first. Inspect the result before publishing.",
  cli:{description:"Bundle operations",selector:"area",commands:{group:{description:"Manage bundles",value:"bundle",selector:"action",commands:{take:{
    description:"Collect named items with optional labels",value:"collect",examples:["bl nested group take --count 2 first second"],
    flags:{count:{type:"number",required:true,description:"Number of items to collect"},tag:{type:"string",multiple:true,description:"Labels applied to the bundle"}},
    positionals:[{name:"item",key:"ids",type:"string",multiple:true,required:true,description:"Items to include"}]
  }}}}},handler:input=>input}));}};`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    const prefix = ["--workspace", "help"];
    expect(
      await host.cli([
        ...prefix,
        "nested",
        "group",
        "take",
        "--count",
        "2",
        "--tag",
        "one",
        "--tag=two",
        "a",
        "b",
      ]),
    ).toEqual({
      area: "bundle",
      action: "collect",
      count: 2,
      tag: ["one", "two"],
      ids: ["a", "b"],
    });
    expect(await host.cli([...prefix, "nested", "group", "take", "a"], false)).toContain(
      "Required flag",
    );
    expect(
      await host.cli([...prefix, "nested", "group", "take", "--count=", "a"], false),
    ).toContain("Expected a number");
    expect(
      await host.cli([...prefix, "nested", "group", "take", "--count=2", "--count=3", "a"], false),
    ).toContain("Repeated flag");
    const catalog = z.compile(z.array(z.object({ name: z.string() })));
    const rootDiscovery = await host.cli([...prefix, "help"]);
    const rootNames = catalog
      .parse(rootDiscovery)
      .map((op) => op.name)
      .toSorted();
    expect(rootNames).toEqual([
      "await",
      "batch",
      "bins",
      "edge",
      "events",
      "nested",
      "node",
      "query",
    ]);
    expect(JSON.stringify(rootDiscovery)).not.toContain("jsonSchema");
    const [nodeOperation] = z
      .compile(
        z.tuple([
          z.object({
            cli: z.object({ commands: z.record(z.string(), z.unknown()) }),
          }),
        ]),
      )
      .parse(await host.cli([...prefix, "help", "node"]));
    const nodeCommands = Object.keys(nodeOperation.cli.commands).toSorted();
    expect(nodeCommands).toEqual(
      [
        "add",
        "archive",
        "burn",
        "list",
        "ready",
        "set-attributes",
        "show",
        "subgraph",
        "supersede",
        "update",
      ].toSorted(),
    );
    const nodeInputSchema = z
      .compile(
        z.object({
          oneOf: z.array(
            z.object({
              properties: z.object({
                command: z.object({ const: z.string() }),
                title: z.object({ type: z.string(), minLength: z.number() }).optional(),
                attributes: z.object({ type: z.string() }).optional(),
              }),
              required: z.array(z.string()),
            }),
          ),
        }),
      )
      .parse(
        z
          .array(z.object({ jsonSchema: z.object({ input: z.unknown() }) }))
          .parse(await host.cli([...prefix, "schema", "node"]))[0]?.jsonSchema.input,
      );
    expect(
      nodeInputSchema.oneOf.map((variant) => variant.properties.command.const).toSorted(),
    ).toEqual(nodeCommands);
    const addSchema = nodeInputSchema.oneOf.find(
      (variant) => variant.properties.command.const === "add",
    );
    expect(addSchema?.required).toContain("title");
    expect(addSchema).toMatchObject({
      properties: {
        title: { type: "string", minLength: 1 },
        attributes: { type: "object" },
      },
    });
    const nestedNode = z
      .compile(
        z.object({
          id: z.string(),
          title: z.string(),
          attributes: z.record(z.string(), z.json()),
        }),
      )
      .parse(
        await host.cli([
          ...prefix,
          "node",
          "add",
          "Nested root",
          "--attributes",
          '{"kind":"root"}',
        ]),
      );
    expect(nestedNode).toMatchObject({ title: "Nested root", attributes: { kind: "root" } });
    expect(await host.cli([...prefix, "node", "show", nestedNode.id])).toMatchObject({
      id: nestedNode.id,
      title: "Nested root",
    });
    expect(await host.cli([...prefix, "node", "add"], false)).toContain(
      "Required positional: title",
    );
    expect(
      await host.cli([...prefix, "node", "add", "Invalid", "--attributes", "[]"], false),
    ).toContain("validation");
    const nodeUpdateHelp = await host.cli([...prefix, "help", "node", "update"]);
    expect(nodeUpdateHelp).toMatchObject([
      {
        name: "node",
        path: ["update"],
        cli: { flags: { "expected-revision": { type: "number" } } },
      },
    ]);
    const leaf = await host.cli([...prefix, "help", "nested", "group", "take"]);
    expect(leaf).toMatchObject([
      { name: "nested", cli: { description: "Collect named items with optional labels" } },
    ]);
    expect(await host.cli([...prefix, "nested", "group", "take", "--help"])).toEqual(leaf);
    expect(await host.cli([...prefix, "about", "nested"])).toEqual([
      {
        name: "nested",
        path: [],
        about: "Collect explicitly selected items into a bundle.",
      },
    ]);
    expect(await host.cli([...prefix, "prime", "nested"])).toEqual([
      {
        name: "nested",
        path: [],
        primer: "Choose items first. Inspect the result before publishing.",
      },
    ]);
    expect(await host.cli([...prefix, "about", "nested", "group", "take"])).toEqual([
      {
        name: "nested",
        path: ["group", "take"],
        about: "No conceptual guidance is declared for nested group take.",
      },
    ]);
    expect(JSON.stringify(leaf)).not.toContain("jsonSchema");
    const rootHelp = z
      .array(z.object({ name: z.string(), cli: z.object({ description: z.string() }) }))
      .parse(rootDiscovery);
    expect(rootHelp.find((op) => op.name === "nested")?.cli).toEqual({
      description: "Bundle operations",
    });
    const selectedOperationHelp = await host.cli([...prefix, "help", "nested"]);
    expect(await host.cli([...prefix, "schema", "nested"])).toMatchObject([
      { jsonSchema: { input: { properties: { count: { type: "integer" } } } } },
    ]);
    const operationHelp = z
      .array(z.object({ cli: z.object({ commands: z.record(z.string(), z.unknown()) }) }))
      .parse(selectedOperationHelp);
    expect(operationHelp.at(0)?.cli.commands["group"]).not.toHaveProperty("commands");
    const groupHelp = z
      .array(z.object({ cli: z.object({ commands: z.record(z.string(), z.unknown()) }) }))
      .parse(await host.cli([...prefix, "help", "nested", "group"]));
    expect(groupHelp.at(0)?.cli.commands["take"]).not.toHaveProperty("flags");
    for (const tier of ["about", "prime"]) {
      expect(await host.cli([...prefix, tier], false)).toContain(`${tier} requires an operation`);
    }
    const human = await runTerminal(host, [...prefix, "help", "nested", "group", "take"]);
    expect(human.code).toBe(0);
    for (const text of [
      "Usage",
      "Arguments",
      "Flags",
      "Examples",
      "--count",
      "required",
      "repeatable",
    ])
      expect(human.output).toContain(text);
    expect(human.output).not.toContain("\u001B[");
    expect(human.output.trimStart().startsWith("[")).toBe(false);
    expect((await runTerminal(host, [...prefix, "help", "nested"], false)).output).toContain(
      "\u001B[",
    );
    const prime = (await runTerminal(host, [...prefix, "prime", "nested"])).output;
    expect(prime).toContain("Choose items first.");
    expect(prime).not.toContain("Usage");
    expect(prime).not.toContain("properties");
    const about = (await runTerminal(host, [...prefix, "about", "nested"])).output;
    expect(about).toContain("Collect explicitly selected items");
    expect(about).not.toContain("Usage");
    const machine = await runTerminal(host, [
      ...prefix,
      "--json",
      "help",
      "nested",
      "group",
      "take",
    ]);
    expect(JSON.parse(machine.output)).toEqual(leaf);
    expect(await host.cli([...prefix, "help", "--json", "nested", "group", "take"])).toEqual(leaf);
  } finally {
    await host.close();
  }
}, 60000);

// -- Private helpers --

async function runCli(
  host: Awaited<ReturnType<typeof system>>,
  args: string[],
  input = "",
  env: Record<string, string | undefined> = {},
  binary = host.blBin,
): Promise<CliResult> {
  const child = Bun.spawn([binary, ...args], {
    cwd: host.dir,
    env: { ...host.env, ...env },
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function runTerminal(
  host: Awaited<ReturnType<typeof system>>,
  args: string[],
  noColor = true,
  binary = host.blBin,
): Promise<TerminalResult> {
  const ended = Promise.withResolvers<void>();
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([binary, ...args], {
    cwd: host.dir,
    env: { ...host.env, TERM: "xterm-256color", NO_COLOR: noColor ? "1" : undefined },
    terminal: {
      cols: 64,
      rows: 30,
      data(_, bytes) {
        output += decoder.decode(bytes, { stream: true });
      },
      exit() {
        ended.resolve();
      },
    },
  });
  try {
    const [code] = await Promise.all([child.exited, ended.promise]);
    return { code, output: (output + decoder.decode()).replaceAll("\r\n", "\n") };
  } finally {
    child.terminal?.close();
  }
}

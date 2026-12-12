import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { fixtureEnv } from "../../fixtures/home.ts";
import { expectProtocol } from "../../wire/protocol.ts";

const main = fileURLToPath(new URL("../../../src/entrypoints/main.ts", import.meta.url));
const client = new URL("../../../src/entrypoints/client.ts", import.meta.url).href;
const presenter = new URL("../../../src/entrypoints/output.ts", import.meta.url).href;

interface Options {
  readonly mode?: string;
  readonly noColor?: string;
  readonly tty?: boolean;
  readonly operation?: string;
  readonly keepOpen?: boolean;
  readonly stallRead?: boolean;
  readonly shortDeadlines?: boolean;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly logicalCwd?: boolean;
  readonly noHome?: boolean;
}

async function run(home: string, options: Options) {
  const compiled = process.env["BOTLAKE_ADMIN_PROBE"];
  const probe =
    compiled === undefined
      ? [process.execPath, fileURLToPath(new URL("../listener/admin-probe.ts", import.meta.url))]
      : [compiled];
  const args =
    options.args === undefined
      ? [
          ...probe,
          options.operation ?? "",
          options.stallRead === true ? "stall" : "read",
          options.shortDeadlines === true ? "short" : "real",
        ]
      : [process.execPath, main, ...options.args];
  const spawnOptions = {
    cwd: home,
    env: {
      ...(options.noHome === true ? {} : fixtureEnv(home, {})),
      BL_ERROR_FORMAT: options.mode,
      NO_COLOR: options.noColor,
      PWD: options.logicalCwd === true ? join(home, "logical") : undefined,
      ...options.env,
    },
    signal: AbortSignal.timeout(3_000),
  };
  if (options.tty === true) {
    const eof = Promise.withResolvers<void>();
    const chunks: Uint8Array[] = [];
    const proc = Bun.spawn(args, {
      ...spawnOptions,
      terminal: {
        data(_, chunk) {
          chunks.push(chunk);
        },
        exit() {
          eof.resolve();
        },
      },
    });
    try {
      const [code] = await Promise.all([proc.exited, eof.promise]);
      return { code, terminal: Buffer.concat(chunks).toString() };
    } finally {
      proc.terminal?.close();
    }
  }
  const proc = Bun.spawn(args, { ...spawnOptions, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function exchange(reply: string | null, options: Options = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "bl-relay-")));
  let request = "";
  let sent = false;
  let halfClosed = false;
  try {
    if (options.logicalCwd === true) await symlink(".", join(home, "logical"));
    let stalled: Socket | undefined;
    await using server = createServer({ allowHalfOpen: true }, (socket) => {
      if (options.stallRead === true) {
        stalled = socket;
        socket.pause();
        return;
      }
      socket.on("end", () => {
        halfClosed = !sent;
        if (options.keepOpen === true) socket.destroy();
      });
      socket.on("data", (bytes: Buffer) => {
        request += bytes.toString();
        if (!request.endsWith("\n") || reply === null) return;
        if (options.keepOpen === true) {
          socket.write(reply);
          return;
        }
        const midway = Math.floor(reply.length / 2);
        socket.write(reply.slice(0, midway));
        setTimeout(() => {
          sent = true;
          socket.end(reply.slice(midway));
        }, 20);
      });
    });
    if (reply !== null) {
      server.listen(join(home, "botlake.sock"));
      await once(server, "listening");
    }
    try {
      const output = await run(home, options);
      return { output, request, halfClosed, home };
    } finally {
      stalled?.destroy();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const raw = String.raw`{"id":9007199254740997, "a":[1.00e+09,-0,{},[]], "escape":"\u003c\"\n"}`;
const rawPretty = String.raw`{
  "id": 9007199254740997,
  "a": [
    1.00e+09,
    -0,
    {},
    []
  ],
  "escape": "\u003c\"\n"
}`;

test("writes the request line without half-closing, then relays raw output and diagnostics", async () => {
  const { home, request, halfClosed, output } = await exchange(
    ` {\n"ok":true, "result":${raw}, "diagnostics":"first\\nlast"}\n`,
    { operation: "lake-install-start" },
  );
  expect(halfClosed).toBe(false);
  const id = /"request_id":"([A-Z2-7]{26})"/u.exec(request)?.[1];
  expect(id).toBeDefined();
  expect(request).toEndWith("\n");
  expectProtocol(
    request,
    JSON.stringify({
      protocol_version: 1,
      request_id: id,
      operation: "lake-install-start",
      workspace: "target",
      cwd: home,
      payload: { env: { A: "first", Z: "<&>" } },
    }),
  );
  expect(output).toEqual({ code: 0, stdout: `${raw}\n`, stderr: "first\nlast" });
});

test("indents without re-encoding tokens on a terminal and renders explicit plain text on a pipe", async () => {
  const reply = `{"ok":true,"result":${raw}}\n`;
  expect((await exchange(reply, { tty: true })).output).toEqual({
    code: 0,
    terminal: `${rawPretty.replaceAll("\n", "\r\n")}\r\n`,
  });
  expect((await exchange('{"ok":true,"result":"a\\nb"}\n', { tty: true })).output).toEqual({
    code: 0,
    terminal: "a\r\nb\r\n",
  });
  expect(
    (await exchange('{"ok":true,"result":"a\\nb","content_type":"text/plain"}')).output,
  ).toEqual({
    code: 0,
    stdout: "a\nb\n",
    stderr: "",
  });
});

test("retains remote error bytes, diagnostics, and Go's details and color rules", async () => {
  const failure = `{"type":"error", "code":"example", "message":"bad", "details":${raw}}`;
  const reply = `{"ok":false,"diagnostics":"note\\n","error":${failure}}\n`;
  expect((await exchange(reply, { mode: "json" })).output).toEqual({
    code: 1,
    stdout: "",
    stderr: `note\n${failure}\n`,
  });
  expect((await exchange(reply, { mode: "plain" })).output).toEqual({
    code: 1,
    stdout: "",
    stderr: `note\nerror [example]: bad\n${raw}\n`,
  });
  const details = rawPretty
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
  expect((await exchange(reply, { mode: "pretty" })).output).toEqual({
    code: 1,
    stdout: "",
    stderr: `note\nerror [example]: bad\n${details}\n`,
  });
  expect((await exchange(reply, { tty: true })).output).toEqual({
    code: 1,
    terminal: `note\r\n\u001B[1;31merror [example]\u001B[0m: bad\r\n${details.replaceAll("\n", "\r\n")}\r\n`,
  });
  expect((await exchange(reply, { tty: true, noColor: "" })).output).toEqual({
    code: 1,
    terminal: `note\r\nerror [example]: bad\r\n${details.replaceAll("\n", "\r\n")}\r\n`,
  });
  expect(
    (await exchange('{"ok":false,"error":{"code":8,"message":"not a typed error"}}')).output,
  ).toEqual({
    code: 1,
    stdout: "",
    stderr: '{"code":8,"message":"not a typed error"}\n',
  });
});

test("reports malformed and unsupported replies and gives the Go-compatible dial error", async () => {
  for (const [reply, message] of [
    ['{"ok":true}', "malformed result"],
    ['{"ok":true,"result":42,"content_type":"text/plain"}', "text result is not a string"],
    [
      '{"ok":true,"result":42,"content_type":"text/html"}',
      "unsupported result content type: text/html",
    ],
    ['{"ok":true,"result":42}\n{}', "expected one JSON value"],
  ] as const) {
    const { output } = await exchange(reply, { mode: "json" });
    expect(output).toMatchObject({ code: 1, stdout: "" });
    if (!("stderr" in output)) throw new Error("expected a pipe");
    expectProtocol(
      output.stderr,
      JSON.stringify({ code: "cli", details: null, message, type: "local" }),
    );
  }
  const { home, output } = await exchange(null);
  expect(output).toEqual({
    code: 1,
    stdout: "",
    stderr: `error [cli]: Botlake is unreachable; run botlake start: dial unix ${join(home, "botlake.sock")}: connect: no such file or directory\n`,
  });
  expect((await exchange(null, { noHome: true })).output).toEqual({
    code: 1,
    stdout: "",
    stderr: "error [cli]: $HOME is not defined\n",
  });
});

test("a pending dial is cancelled at one second without starting the request deadline", async () => {
  const home = await mkdtemp(join(tmpdir(), "admin-dial-"));
  try {
    // Keep an unconnected real Socket pending so the test is independent of kernel backlog policy.
    const program = `
      import { mock } from "bun:test";
      const net = await import("node:net");
      const { Socket } = net;
      const socket = new Socket();
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (fn, timeout, ...args) => {
        console.log("deadline " + timeout);
        return schedule(fn, timeout, ...args);
      };
      mock.module("node:net", () => ({ ...net, createConnection: () => socket }));
      const { relay } = await import(${JSON.stringify(client)});
      const { printFailure } = await import(${JSON.stringify(presenter)});
      const start = performance.now();
      try { await relay("status"); }
      catch (error) { printFailure(error); process.exitCode = 1; }
      console.log("destroyed " + socket.destroyed);
      console.log("elapsed " + Math.round(performance.now() - start));
    `;
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: fixtureEnv(home, {}),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(3_000),
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("i/o timeout");
    const [timer, cleanup, elapsed] = stdout.trim().split("\n");
    expect(timer).toBe("deadline 1000");
    expect(cleanup).toBe("destroyed true");
    expect(Number(elapsed?.slice("elapsed ".length))).toBeGreaterThanOrEqual(950);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("uses an absolute post-connect deadline, extended only for install, and waits for response EOF", async () => {
  for (const [operation, deadline] of [
    ["lake-start", 30_000],
    ["lake-install-start", 150_000],
  ] as const) {
    const { home, output } = await exchange(
      '{"ok":true,"diagnostics":"not complete","result":42}\n',
      {
        operation,
        keepOpen: true,
        shortDeadlines: true,
      },
    );
    expect(output).toEqual({
      code: 1,
      stdout: "",
      stderr: `deadline 1000\ndeadline ${deadline}\nerror [cli]: read unix ${process.platform === "linux" ? "@" : ""}->${join(home, "botlake.sock")}: i/o timeout\n`,
    });
  }
});

test("a post-connect write deadline exits even when the peer never reads", async () => {
  const { home, output } = await exchange("", { stallRead: true, shortDeadlines: true });
  expect(output).toEqual({
    code: 1,
    stdout: "",
    stderr: `deadline 1000\ndeadline 30000\nerror [cli]: write unix ${process.platform === "linux" ? "@" : ""}->${join(home, "botlake.sock")}: i/o timeout\n`,
  });
});

test("CLI dispatch sends install options, full caller env and logical cwd, and relays inspect", async () => {
  const env = { BL_AUDIENCE: "", BL_WORKSPACE: "must-not-replace-explicit-target", CUSTOM: "<&>" };
  const install = await exchange('{"ok":true,"result":null}', {
    args: ["lake", "start", "--install", "--workspace", "my-lake"],
    env,
    logicalCwd: true,
  });
  const logical = join(install.home, "logical");
  const installRequest: unknown = JSON.parse(install.request);
  const requestId: unknown = expect.stringMatching(/^[A-Z2-7]{26}$/u);
  expect(installRequest).toEqual({
    protocol_version: 1,
    request_id: requestId,
    operation: "lake-install-start",
    workspace: "my-lake",
    cwd: logical,
    payload: { env: { ...env, BL_HOME: install.home, PWD: logical } },
  });
  expect(install.output).toEqual({
    code: 0,
    stdout: "null\n",
    stderr:
      "warning: BL_AUDIENCE is set at lake startup; it is session-scoped, not a lake default, and will be removed from managed agent launches\n",
  });

  const inspect = await exchange('{"ok":true,"result":{"ready":true}}', { args: ["inspect"] });
  const inspectRequest: unknown = JSON.parse(inspect.request);
  expect(inspectRequest).toEqual({
    protocol_version: 1,
    request_id: requestId,
    operation: "inspect",
    cwd: inspect.home,
    payload: {},
  });
  expect(inspect.output).toEqual({ code: 0, stdout: '{"ready":true}\n', stderr: "" });
});

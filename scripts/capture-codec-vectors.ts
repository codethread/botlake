/**
 * Captures the raw bytes the Go supervisor and admin client write that the parity tool does not
 * record byte for byte, as oracles for the Bun wire codecs:
 *
 * - `lifecycle/codec.json`: the `BOTLAKE_LAUNCH` value and the `activate` and `drain` control
 *   lines, recorded by a stand-in lake runner across start, restart and stop.
 * - `wire/codec.json`: Go's string escaping in an error frame, and request lines written by the
 *   Go admin client to a stand-in socket.
 *
 * Usage: `bun scripts/capture-codec-vectors.ts` from the repository root. It builds the CLIs
 * through the blackbox fixture, runs everything under a temporary home in `$TMPDIR`, and
 * overwrites both files under `cli/botlake/test/vectors/`. Paths, generations and request IDs
 * are recorded as captured; tests only need them to be consistent within a file.
 */
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { executables } from "../tests/blackbox/fixtures/executables.ts";

const root = resolve(import.meta.dir, "..");
const vectors = join(root, "cli/botlake/test/vectors");

/** A lake runner that records what the supervisor sends it and completes every handshake. */
const runner = `
import { appendFileSync, writeFileSync } from "node:fs";
const dir = process.env.CODEC_CAPTURE;
const raw = process.env.BOTLAKE_LAUNCH;
const launch = JSON.parse(raw);
writeFileSync(\`\${dir}/launch-\${launch.generation}\`, raw);
const output = Bun.file(3).writer();
const send = (message) => { output.write(JSON.stringify(message) + "\\n"); output.flush(); };
send({ v: 1, kind: "prepared", generation: launch.generation, wire_version: 1, name: "codec", core_version: "0.0.0-codec" });
let text = "";
for await (const chunk of Bun.stdin.stream()) {
  appendFileSync(\`\${dir}/control-\${launch.generation}\`, chunk);
  text += new TextDecoder().decode(chunk);
  let newline;
  while ((newline = text.indexOf("\\n")) >= 0) {
    const control = JSON.parse(text.slice(0, newline));
    text = text.slice(newline + 1);
    if (control.kind === "activate")
      send({ v: 1, kind: "ready", generation: launch.generation, info: { name: "codec", coreVersion: "0.0.0-codec", path: launch.workspace } });
    if (control.kind === "drain") {
      send({ v: 1, kind: "stopped", generation: launch.generation });
      await output.end();
      process.exit(0);
    }
  }
}
`;

/** Keys and values that exercise Go's map ordering and string escaping. */
const env = {
  Z: "<&>",
  A: "line sep ",
  é: "accent",
  "😀": "astral",
  ﬀ: "above the surrogates",
  B: '\b\f\t\n\r\u0001\u001F\u007F"\\/',
};

/** An operation name Go echoes in its error frame, covering every escape class. */
const operation = '<&>  \b\f\n\r\t\u0001\u001F\u007F"\\/é😀\uD800x';

async function wire(socket: string, bytes: string): Promise<string> {
  const connection = createConnection({ path: socket });
  const chunks: Buffer[] = [];
  connection.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  await new Promise<void>((done, failed) => {
    connection.on("end", done);
    connection.on("error", failed);
    connection.write(bytes);
  });
  return Buffer.concat(chunks).toString("utf8");
}

function request(op: string, workspace: string, payload: unknown): string {
  return `${JSON.stringify({ protocol_version: 1, request_id: `codec-${op}`, operation: op, workspace, payload })}\n`;
}

async function expectOk(reply: string): Promise<void> {
  const frame: unknown = JSON.parse(reply);
  if (typeof frame !== "object" || frame === null || !("ok" in frame) || frame.ok !== true)
    throw new Error(`supervisor refused: ${reply}`);
}

async function lifecycle(supervisor: string, dir: string) {
  const home = join(dir, "home");
  const capture = join(dir, "capture");
  const workspace = join(dir, "codec");
  const runtime = join(workspace, ".botlake/node_modules/@botlake/core/src/runtime");
  await Promise.all([mkdir(home), mkdir(capture), mkdir(runtime, { recursive: true })]);
  await writeFile(join(runtime, "runner.ts"), runner);

  const daemon = Bun.spawn([supervisor, "start"], {
    env: { PATH: process.env["PATH"], HOME: dir, BL_HOME: home, CODEC_CAPTURE: capture },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = daemon.stdout.getReader();
    const ready = await reader.read();
    if (!new TextDecoder().decode(ready.value).includes('"ready":true'))
      throw new Error(`supervisor did not start: ${await new Response(daemon.stderr).text()}`);
    const socket = join(home, "botlake.sock");
    const started = await wire(socket, request("lake-start", workspace, { env }));
    await expectOk(started);
    const escaped = await wire(socket, request(operation, "", null));
    await expectOk(await wire(socket, request("lake-restart", workspace, { env: {} })));
    await expectOk(await wire(socket, request("lake-stop", workspace, null)));
    await wire(socket, request("stop", "", null));
    await daemon.exited;

    const files = await readdir(capture);
    const read = (name: string) => readFile(join(capture, name), "utf8");
    // Launch order: the restart's generation is the one whose control log has no restart drain.
    const generations = await Promise.all(
      files
        .filter((name) => name.startsWith("control-"))
        .map(async (name) => ({
          generation: name.slice("control-".length),
          control: await read(name),
        })),
    );
    const first = generations.find(({ control }) => control.includes('"reason":"restart"'));
    const second = generations.find(({ control }) => control.includes('"reason":"stop"'));
    if (first === undefined || second === undefined)
      throw new Error(`unexpected capture: ${files.join(", ")}`);
    return {
      escaped: { request: request(operation, "", null), reply: escaped },
      lifecycle: {
        source: "Go supervisor through scripts/capture-codec-vectors.ts",
        launches: [
          { env, value: await read(`launch-${first.generation}`) },
          { env: {}, value: await read(`launch-${second.generation}`) },
        ],
        controls: [...first.control.split(/(?<=\n)/u), ...second.control.split(/(?<=\n)/u)],
      },
    };
  } finally {
    daemon.kill("SIGKILL");
  }
}

/** Request lines the Go admin client writes, read by a stand-in supervisor socket. */
async function requests(admin: string, dir: string) {
  const home = join(dir, "admin-home");
  await mkdir(home);
  const lines: string[] = [];
  const server = createServer((connection) => {
    let text = "";
    connection.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (!text.includes("\n")) return;
      lines.push(text);
      connection.end('{"ok":true,"result":{}}\n');
    });
  });
  await new Promise<void>((done) => {
    server.listen(join(home, "botlake.sock"), done);
  });
  try {
    for (const args of [
      ["env", "add", `K=${env.B}<&>😀`],
      ["env", "remove", "K"],
      ["status"],
      ["lake", "list"],
    ]) {
      const child = Bun.spawn([admin, ...args], {
        cwd: dir,
        env: { PATH: process.env["PATH"], HOME: dir, BL_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      if ((await child.exited) !== 0)
        throw new Error(
          `botlake ${args.join(" ")} failed: ${await new Response(child.stderr).text()}`,
        );
    }
  } finally {
    server.close();
  }
  return lines;
}

process.env["BOTLAKE_SUPERVISOR"] = "go";
process.env["BOTLAKE_ADMIN"] = "go";
const { supervisor, admin } = await executables();
const dir = await mkdtemp(join(tmpdir(), "codec-vectors-"));
try {
  const captured = await lifecycle(supervisor, dir);
  const admitted = await requests(admin, dir);
  await mkdir(join(vectors, "wire"), { recursive: true });
  await mkdir(join(vectors, "lifecycle"), { recursive: true });
  await writeFile(
    join(vectors, "lifecycle/codec.json"),
    `${JSON.stringify(captured.lifecycle, null, 2)}\n`,
  );
  await writeFile(
    join(vectors, "wire/codec.json"),
    `${JSON.stringify(
      {
        source: "Go supervisor and admin client through scripts/capture-codec-vectors.ts",
        escapedError: captured.escaped,
        clientRequests: admitted,
      },
      null,
      2,
    )}\n`,
  );
  await appendFile("/dev/stdout", `captured into ${vectors}\n`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

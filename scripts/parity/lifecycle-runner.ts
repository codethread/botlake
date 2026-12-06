// Synthetic lake runner, copied into each disposable workspace's local Core install.
// The supervisor still owns the real lease, spawn, control pipes and HTTP relay.
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

function readObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return { ...value };
}

const rawLaunch = process.env["BOTLAKE_LAUNCH"];
assert.ok(rawLaunch !== undefined, "missing BOTLAKE_LAUNCH");
const launch = readObject(rawLaunch);
function coordinate(key: string): string {
  const value = launch[key];
  assert.ok(typeof value === "string", `missing launch ${key}`);
  return value;
}
const workspace = coordinate("workspace");
const generation = coordinate("generation");
const socket = coordinate("socket");
const { name, wireVersion, failCleanup } = readObject(
  await Bun.file(join(workspace, "scenario.json")).text(),
);
assert.ok(
  typeof name === "string" && typeof wireVersion === "number" && typeof failCleanup === "boolean",
);
const coreVersion = "0.0.0-parity";
const output = Bun.file(3).writer();

async function emit(kind: string, extra: object = {}) {
  await output.write(`${JSON.stringify({ v: 1, generation, kind, ...extra })}\n`);
  await output.flush();
}

function record(event: object) {
  appendFileSync(join(workspace, "events.jsonl"), `${JSON.stringify(event)}\n`);
}

async function waitForRelease() {
  const release = join(workspace, "release");
  const deadline = Date.now() + 15000;
  while (!(await Bun.file(release).exists())) {
    if (Date.now() > deadline) throw new Error("Fixture release timed out");
    await Bun.sleep(5);
  }
}

const pending = new Map<
  string,
  { response: ServerResponse; frame: (kind: string, rest?: string) => string }
>();
async function serve(request: IncomingMessage, response: ServerResponse) {
  if (request.url === "/redirect-target") {
    assert.equal(request.method, "GET");
    record({ kind: "redirect-followup", method: request.method });
    // Keep the observable error body identical whether or not the supervisor follows.
    response.writeHead(400);
    response.end("fixture redirect\n");
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    assert.ok(Buffer.isBuffer(chunk));
    chunks.push(chunk);
  }
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    Buffer.concat(chunks),
  );
  const { name: op, invocation_id: id } = readObject(body);
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/invoke");
  assert.ok(typeof op === "string" && typeof id === "string");
  const frame = (kind: string, rest = "") =>
    `{"kind":${JSON.stringify(kind)},"invocation_id":${JSON.stringify(id)}${rest}}\n`;
  const open = frame("stream");
  const item = frame(
    "item",
    ',"value":{"emoji":"😀",' +
      String.raw`"pid":9007199254740993,"handle":"process-00000000000000000000000000000001","escaped":"\u0061 \\\"", "raw":[1e2, -0, 9007199254740993]}`,
  );
  const end = frame("end");
  const error = frame(
    "error",
    `,"error":{"type":"error", "code":"fixture", "message":"fixture <&> error", "details":{"raw":[1e2, -0, 9007199254740993]}}`,
  );
  record({ kind: "post", op, method: request.method, path: request.url, body });
  if (op === "redirect") {
    response.writeHead(302, { location: "/redirect-target" });
    response.end("fixture redirect\n");
    return;
  }
  if (op === "non-200-reply") {
    response.writeHead(400);
    response.end("fixture rejected\n");
    return;
  }
  response.setHeader("content-type", "application/x-ndjson");
  switch (op) {
    case "unary-result":
      // Upstream EOF without LF is valid. Go compacts and HTML-escapes the wrapped result.
      response.end(
        frame(
          "result",
          `,"content_type":"application/json","value":{"markup":"<&>", "raw":[1e2, -0, 9007199254740993]}`,
        ).slice(0, -1),
      );
      return;
    case "stream": {
      const bytes = Buffer.from(
        open + item.replace("\n", "\r\n") + frame("item", ',"value":null') + end,
      );
      const split = bytes.indexOf(Buffer.from("😀")) + 2;
      response.write(bytes.subarray(0, split));
      setImmediate(() => {
        response.end(bytes.subarray(split));
      });
      return;
    }
    case "lake-error-before-opener":
      response.end(error);
      return;
    case "lake-error-after-opener":
      response.end(open + item + error);
      return;
    case "relay-unknown-field":
      response.end(open + item + frame("end", ',"surplus":true'));
      return;
    case "relay-trailing-value":
      response.end(open + `${end.trimEnd()} {}\n`);
      return;
    case "relay-wrong-id":
      response.end(open + end.replace(JSON.stringify(id), '"mismatch"'));
      return;
    case "relay-no-opener":
      response.end(item);
      return;
    case "relay-duplicate-opener":
      response.end(open + open);
      return;
    case "relay-result-inside-stream":
      response.end(open + frame("result", ',"value":42'));
      return;
    case "relay-omitted-item":
      response.end(open + frame("item"));
      return;
    case "disconnected-quiet-upstream": {
      let beforeNextFrame = true;
      response.once("close", () => {
        record({ kind: "quiet-closed", beforeNextFrame });
      });
      response.write(open);
      await waitForRelease();
      beforeNextFrame = false;
      if (!response.destroyed) response.end(item + end);
      return;
    }
    case "unintentional-exit":
    case "lake-death-mid-stream":
      if (op === "unintentional-exit") writeSync(1, "fixture crash log witness\n");
      response.write(open + item);
      await waitForRelease();
      return process.exit(23);
    case "held-stream":
      response.write(open + item);
      break;
    case "late-opener":
    case "held-unary":
    case "complete-during-drain":
      response.flushHeaders();
      break;
    case "unsolicited-prepared":
      await emit("prepared", { wire_version: wireVersion, name, core_version: coreVersion });
      response.end(frame("result", ',"value":null'));
      return;
    case "generation-ping":
      response.end(frame("result", `,"value":${JSON.stringify(generation)}`));
      return;
    case "invocation-payload":
    case "new-during-drain":
    case "ping":
      response.end(frame("result", ',"value":null'));
      return;
    default:
      throw new Error(`Unexpected invocation ${op}`);
  }
  pending.set(op, { response, frame });
}

const server = createServer((request, response) => {
  void serve(request, response).catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
});

async function handleControl(control: Record<string, unknown>) {
  assert.equal(control["v"], 1);
  assert.equal(control["generation"], generation);
  record(control);
  if (control["kind"] === "activate") {
    const listening = once(server, "listening");
    server.listen(socket);
    await listening;
    await emit("ready", { info: { name, coreVersion, path: workspace } });
    return;
  }
  assert.equal(control["kind"], "drain");
  if (name === "invalid-stop-message" || name === "stop-reply-read-error") {
    if (name === "invalid-stop-message")
      await emit("ready", { info: { name, coreVersion, path: workspace } });
    else {
      await output.write('{"bad_stop_field":true}\n');
      await output.flush();
    }
    // Go returns early. Hold the lease until the driver observes that reply.
    await waitForRelease();
    process.exit(0);
  }
  const late = pending.get("late-opener");
  if (late !== undefined) late.response.write(late.frame("stream"));
  if (pending.size > 0) await waitForRelease();
  for (const [op, { response, frame }] of pending) {
    response.end(
      op === "complete-during-drain"
        ? frame("result", ',"value":"finished while draining"')
        : frame(
            "error",
            ',"error":{"type":"error","code":"drained","message":"runner drain","details":null}',
          ),
    );
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  if (failCleanup === true) {
    // After reading failed, Go waits for this runner to exit. Keep its *reply pipe* open
    // independently until the admin has the failure: a simultaneous EOF is a separate race,
    // not the cleanup-error contract. The bounded witness inherits no lease and sends no bytes.
    Bun.spawn(
      [
        "/bin/sh",
        "-c",
        'i=0; while [ -d "${1%/*}" ] && [ ! -e "$1" ] && [ "$i" -lt 100 ]; do /bin/sleep 0.1; i=$((i+1)); done',
        "sh",
        join(workspace, "release"),
      ],
      { stdin: "ignore", stdout: 3, stderr: "ignore" },
    ).unref();
    await emit("failed", {
      phase: "drain",
      error: { type: "error", code: "runtime", message: "cleanup-boom", details: null },
    });
  } else {
    await emit("stopped");
    if (name === "hung-after-stopped") {
      record({ kind: "stop-reply-sent", generation });
      // Go waits without a deadline here. The harness releases it after sampling; this
      // bounded fallback still exits if the harness itself fails before reaching cleanup.
      await waitForRelease();
    }
  }
  await output.end();
  process.exit(failCleanup === true ? 1 : 0);
}

await emit("prepared", { wire_version: wireVersion, name, core_version: coreVersion });
const stdin = Bun.stdin.stream().pipeThrough(new TextDecoderStream());
let buffer = "";
for await (const chunk of stdin) {
  buffer += chunk;
  for (let newline; (newline = buffer.indexOf("\n")) !== -1;) {
    const control = readObject(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    await handleControl(control);
  }
}

// Control EOF without a drain means the fixture supervisor died; never retain the listener.
process.exit(1);

import { z } from "zod";

import type { Host, Trace } from "./trace.ts";

export async function capture(host: Host, trace: Trace): Promise<void> {
  const base = { protocol_version: 1, request_id: "wire-1", operation: "status" };
  const status = JSON.stringify(base);
  async function record(name: string, bytes: string, halfClose = false, padding = 0) {
    const request = padding > 0 ? bytes.padEnd(padding - 1) + "\n" : bytes;
    trace.add(name, {
      request: trace.paths(bytes),
      ...(padding > 0 ? { padWithSpacesTo: padding - 1, suffix: "\n" } : {}),
      halfClose,
      reply: trace.control(await host.wire(request, halfClose)),
      close: "eof",
    });
  }
  await record("status-empty", status + "\n");
  const inspected = z
    .discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        result: z.object({
          runtime: z.literal("bun"),
          runtimeVersion: z.string().min(1),
          addonPath: z.string().min(1),
          members: z.tuple([]),
        }),
      }),
      z.object({
        ok: z.literal(false),
        error: z.object({
          code: z.literal("botlake"),
          message: z.literal("unknown Botlake operation: inspect"),
        }),
      }),
    ])
    .parse(JSON.parse(await host.wire(JSON.stringify({ ...base, operation: "inspect" }) + "\n")));
  trace.add("inspect", { inspectSupported: inspected.ok });
  await record("unknown-field", JSON.stringify({ ...base, extra: true }) + "\n");
  await record("trailing-value", status + " {}\n");
  await record("bad-syntax", "{oops\n");
  await record("bad-version-type", JSON.stringify({ ...base, protocol_version: "1" }) + "\n");
  await record("null", "null\n");
  await record("missing-version", '{"request_id":"wire","operation":"status"}\n');
  await record("missing-id", '{"protocol_version":1,"operation":"status"}\n');
  await record("blank", "\n");
  await record("crlf", status + "\r\n");
  const eofReply = await host.wire(status, true);
  trace.add("eof-no-newline", {
    request: status,
    halfClose: true,
    reply: trace.control(eofReply),
    close: "eof",
  });
  // Same bytes, but neither LF nor FIN. Keep the watchdog outside the initial 10 s deadline.
  const timedOut = await host.wire(status, false, 15_000);
  if (timedOut !== "" && timedOut !== eofReply)
    throw new Error(`Unexpected reply at request deadline: ${timedOut}`);
  trace.add("request-line-deadline", {
    request: status,
    halfClose: false,
    returnedStatusReply: timedOut !== "",
    close: "eof",
  });
  await record("boundary-accepted", status, false, 4 * 1024 * 1024);
  await record("boundary-rejected", status, false, 4 * 1024 * 1024 + 1);
  // If Go decoded the key it reaches dispatch for codec-probe. A strict decoder can
  // reject these cases while changing only error.message, never the whole response.
  const probe = JSON.stringify({ ...base, operation: "codec-probe" });
  await record("case-fold", probe.replace('"operation"', '"Operation"') + "\n");
  await record(
    "duplicate-key",
    probe.replace('"codec-probe"', '"status","operation":"codec-probe"') + "\n",
  );
  await record("two-lines", status + "\n{}\n");
  const workspace = await host.workspace("wire", []);
  const op = async (operation: string, payload?: object | null, name = operation) =>
    record(name, JSON.stringify({ ...base, operation, workspace, payload }) + "\n");
  await op("lake-start", { env: {} });
  // The published workspace is already installed: this is the idempotent install-start reply.
  await op("lake-install-start", { env: {} });
  await op("status");
  await op("lake-list");
  await op("lake-resolve");
  await op("lake-status");
  await op("lake-info");
  await op("host-status");
  await op("restart-host");
  await op("lake-status", undefined, "status-after-host-restart");
  await op("env-add", { name: "BOTLAKE_PARITY_VALUE", value: "sample" });
  await op("env-remove", { name: "BOTLAKE_PARITY_VALUE" });
  await op("unknown");
  await op("invoke", null, "invoke-null");
  await op("lake-start", { surplus: true }, "unknown-payload-field");
  await op("lake-restart", { env: {} });
  await op("lake-status", undefined, "status-after-lake-restart");
  await op("lake-stop", { env: {} });
  await host.stopSupervisor(() => op("stop"));
}

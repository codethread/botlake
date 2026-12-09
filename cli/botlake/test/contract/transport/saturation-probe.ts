/**
 * Saturation probe that chose the lake transport (plan: Relay, Risks). Holds more quiet exchanges
 * than the runtime's simultaneous-request limit against one lake, half before headers and half
 * as opened streams, then invokes a second lake and aborts a queued and a delivered caller.
 *
 *   bun saturation-probe.ts --transport fetch|node-http [--raise N] [--hold N] [--lakes PATH]
 *
 * `--raise` sets BUN_CONFIG_MAX_HTTP_REQUESTS inside this process before its first request.
 * `--lakes` is lakes.ts; a compiled probe cannot find its sibling. Prints one JSON result:
 *
 *   bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
 *     saturation-probe.ts --outfile "$TMPDIR/probe"
 *   "$TMPDIR/probe" --transport fetch --lakes "$PWD/lakes.ts"
 */
import { request } from "node:http";
import { parseArgs } from "node:util";

import { startLakes, steer } from "./support.ts";

const { values } = parseArgs({
  options: {
    transport: { type: "string", default: "fetch" },
    raise: { type: "string" },
    hold: { type: "string", default: "300" },
    lakes: { type: "string" },
  },
});
if (values.raise !== undefined) process.env["BUN_CONFIG_MAX_HTTP_REQUESTS"] = values.raise;
const hold = Number(values.hold);

interface Exchange {
  /** Resolves when the first body chunk arrives. */
  readonly firstChunk: Promise<void>;
  /** Settles when the exchange ends for the client, saying how. */
  readonly settled: Promise<string>;
  abort(): void;
}

type Open = (socket: string, route: string, id: string) => Exchange;

const openFetch: Open = (socket, route, id) => {
  const abort = new AbortController();
  const first = Promise.withResolvers<void>();
  const settled = fetch("http://lake/v1/invoke", {
    unix: socket,
    method: "POST",
    body: steer({ route, id }),
    headers: { "content-type": "application/json" },
    keepalive: false,
    timeout: false,
    redirect: "manual",
    signal: abort.signal,
  }).then(async (reply) => {
    for await (const _ of reply.body ?? []) first.resolve();
    return "end";
  });
  return {
    firstChunk: first.promise,
    settled: settled.catch((error: unknown) => `error: ${String(error)}`),
    abort() {
      abort.abort();
    },
  };
};

const openNodeHttp: Open = (socket, route, id) => {
  const abort = new AbortController();
  const first = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<string>();
  const fail = (error: unknown) => {
    settled.resolve(`error: ${String(error)}`);
  };
  const call = request(
    {
      socketPath: socket,
      path: "/v1/invoke",
      method: "POST",
      agent: false,
      headers: { "content-type": "application/json" },
      signal: abort.signal,
    },
    (reply) => {
      reply.on("data", () => {
        first.resolve();
      });
      reply.on("end", () => {
        settled.resolve("end");
      });
      reply.on("error", fail);
    },
  );
  call.on("error", fail);
  call.end(steer({ route, id }));
  return {
    firstChunk: first.promise,
    settled: settled.promise,
    abort() {
      abort.abort();
    },
  };
};

const open = values.transport === "node-http" ? openNodeHttp : openFetch;
const lakes = await startLakes(2, values.lakes);
const [lakeA = "", lakeB = ""] = lakes.sockets;
const race = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, Bun.sleep(ms).then(() => "pending" as const)]);
const delivered = (id: string) => lakes.events.some((e) => e.event === "arrive" && e.id === id);

try {
  // Hold exchanges against A: the first half before headers, the second as opened streams.
  const held = Array.from({ length: hold }, (_, index) =>
    open(lakeA, index < hold / 2 ? "headers" : "stream", `a-${index}`),
  );
  const deadline = Date.now() + 3_000;
  while (lakes.arrived("a-") < hold && Date.now() < deadline) await Bun.sleep(5);
  const heldDelivered = lakes.arrived("a-");

  // A different lake.
  const pingStart = Date.now();
  const ping = open(lakeB, "ping", "b-ping");
  const pingOutcome = await race(ping.settled, 3_000);
  const pingResult = {
    outcome: pingOutcome,
    ms: pingOutcome === "pending" ? null : Date.now() - pingStart,
    delivered: delivered("b-ping"),
  };

  // Abort a caller that was never delivered, if any.
  const queuedIndex = held.findIndex((_, index) => !delivered(`a-${index}`));
  const queued = held[queuedIndex];
  let queuedAbort: { index: number; outcome: string; ms: number | null } | null = null;
  if (queued !== undefined) {
    const started = Date.now();
    queued.abort();
    const outcome = await race(queued.settled, 2_000);
    queuedAbort = {
      index: queuedIndex,
      outcome,
      ms: outcome === "pending" ? null : Date.now() - started,
    };
  }

  // Abort one delivered exchange of each shape and time the lake seeing it.
  const lakeSees = async (index: number, event: string) => {
    const exchange = held[index];
    if (exchange === undefined || index === -1) return null;
    if (event === "cancel") await race(exchange.firstChunk, 2_000);
    const started = Date.now();
    exchange.abort();
    const seen = await lakes.next(event, `a-${index}`);
    return { index, lakeMs: seen === undefined ? null : seen.at - started };
  };
  const firstDelivered = (from: number) =>
    held.findIndex((_, index) => index >= from && delivered(`a-${index}`));
  const abortBeforeHeaders = await lakeSees(firstDelivered(0), "abort");
  const abortMidStream = await lakeSees(firstDelivered(Math.ceil(hold / 2)), "cancel");

  // Release every delivered exchange, so anything queued may now be sent: the ping should
  // finish, and the aborted caller must never arrive.
  for (const [index, exchange] of held.entries()) if (delivered(`a-${index}`)) exchange.abort();
  const pingAfterRelease = await race(ping.settled, 3_000);
  await Bun.sleep(500);
  const abortedLaterDelivered = queuedAbort === null ? null : delivered(`a-${queuedAbort.index}`);

  process.stdout.write(
    `${JSON.stringify({
      runtime: `bun ${Bun.version}+${Bun.revision.slice(0, 9)}`,
      compiled: !process.execPath.endsWith("/bun"),
      transport: values.transport,
      raise: values.raise ?? null,
      hold,
      heldDelivered,
      ping: pingResult,
      queuedAbort,
      abortedLaterDelivered,
      abortBeforeHeaders,
      abortMidStream,
      pingAfterRelease,
    })}\n`,
  );
  for (const exchange of held) exchange.abort();
} finally {
  await lakes.stop();
}
process.exit(0);

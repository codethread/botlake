/**
 * Runner-shaped HTTP servers on Unix sockets for the transport contracts. Run as its own process
 * so the client under test shares no runtime with them:
 *
 *   bun lakes.ts SOCKET...
 *
 * Every socket serves any path the same way, steered by the JSON body
 * `{"route": ROUTE, "id": ID, "ms": N, "bytes": N, "text": S}`. The server prints events to stdout, one JSON
 * object per line with the exchange's `id` and `at` in epoch milliseconds:
 *
 * - `quiet`: answers as runner.ts does, a 200 whose first frame never comes; logs `cancel`.
 * - `headers`: never answers; logs `abort` when the request signal fires.
 * - `stream`: one line, then quiet; logs `cancel`.
 * - `delay`: waits `ms`, then answers with one line and ends.
 * - `gap`: one line, waits `ms`, one more line and ends.
 * - `ping`: answers `pong`.
 * - `reject`: 400 with `text`, or else `bytes` of `x` between spaces. `redirect`: 302.
 * - `die`: one line, another 50 ms later, then the whole process exits mid-reply.
 */

const sockets = process.argv.slice(2);
const log = (event: string, id: string | null, socket: string) => {
  process.stdout.write(`${JSON.stringify({ event, id, socket, at: Date.now() })}\n`);
};
const encoder = new TextEncoder();
const line = (text: string) => encoder.encode(`${text}\n`);

interface Steer {
  readonly route: string;
  readonly id?: string;
  readonly ms?: number;
  readonly bytes?: number;
  readonly text?: string;
}

function parseSteer(value: unknown): Steer {
  if (typeof value !== "object" || value === null || !("route" in value))
    throw new Error("missing route");
  const field = (name: string): unknown => (name in value ? Reflect.get(value, name) : undefined);
  const id = field("id");
  const ms = field("ms");
  const bytes = field("bytes");
  const text = field("text");
  return {
    route: String(field("route")),
    ...(typeof id === "string" ? { id } : {}),
    ...(typeof ms === "number" ? { ms } : {}),
    ...(typeof bytes === "number" ? { bytes } : {}),
    ...(typeof text === "string" ? { text } : {}),
  };
}

for (const socket of sockets) {
  // @ts-expect-error Bun's Unix types omit idleTimeout: oven-sh/bun#46138.
  Bun.serve({
    unix: socket,
    idleTimeout: 0,
    async fetch(request: Request) {
      const steer = parseSteer(await request.json());
      const id = steer.id ?? null;
      log("arrive", id, socket);
      const cancel = () => {
        log("cancel", id, socket);
      };
      switch (steer.route) {
        case "quiet":
          return new Response(
            new ReadableStream({
              pull: () => new Promise<void>(() => {}),
              cancel,
            }),
          );
        case "headers":
          request.signal.addEventListener("abort", () => {
            log("abort", id, socket);
          });
          return new Promise<never>(() => {});
        case "stream":
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(line(`{"kind":"stream"}`));
              },
              cancel,
            }),
          );
        case "delay":
          await Bun.sleep(steer.ms ?? 0);
          log("answer", id, socket);
          return new Response(line(`{"kind":"result"}`));
        case "gap":
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(line(`{"kind":"stream"}`));
                await Bun.sleep(steer.ms ?? 0);
                log("answer", id, socket);
                controller.enqueue(line(`{"kind":"end"}`));
                controller.close();
              },
              cancel,
            }),
          );
        case "ping":
          return new Response("pong");
        case "reject":
          return new Response(steer.text ?? ` ${"x".repeat(steer.bytes ?? 1)} \n`, { status: 400 });
        case "redirect":
          return new Response("moved", { status: 302, headers: { location: "/elsewhere" } });
        case "die":
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(line(`{"kind":"stream"}`));
                await Bun.sleep(50);
                controller.enqueue(line(`{"kind":"item"}`));
                await Bun.sleep(50);
                process.exit(0);
              },
            }),
          );
        default:
          return new Response("unknown route", { status: 404 });
      }
    },
  });
}
log("ready", null, sockets.join(","));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LakeEvent {
  readonly event: string;
  readonly id: string | null;
  readonly at: number;
}

export interface Lakes {
  readonly sockets: readonly string[];
  readonly events: readonly LakeEvent[];
  /** The first `event` logged for exchange `id`, waiting up to `ms`. */
  next(event: string, id: string, ms?: number): Promise<LakeEvent | undefined>;
  arrived(prefix: string): number;
  stop(): Promise<void>;
}

/**
 * Starts lakes.ts serving `count` sockets in a separate process, run by the `bun` on PATH. A
 * compiled caller passes the script's real path.
 */
export async function startLakes(
  count: number,
  script = join(import.meta.dir, "lakes.ts"),
): Promise<Lakes> {
  const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "lake-transport-"));
  const sockets = Array.from({ length: count }, (_, index) => join(dir, `${index}.sock`));
  const events: LakeEvent[] = [];
  const child = Bun.spawn(["bun", script, ...sockets], {
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, BUN_CONFIG_MAX_HTTP_REQUESTS: undefined },
  });
  void (async () => {
    let pending = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) events.push(parseEvent(line));
    }
  })();
  const until = async (predicate: () => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(2);
    return predicate();
  };
  const find = (event: string, id: string) => events.find((e) => e.event === event && e.id === id);
  if (!(await until(() => events.some((event) => event.event === "ready"), 10_000)))
    throw new Error("lakes.ts did not start");
  return {
    sockets,
    events,
    next: async (event, id, ms = 2_000) => {
      await until(() => find(event, id) !== undefined, ms);
      return find(event, id);
    },
    arrived: (prefix) =>
      events.filter((event) => event.event === "arrive" && event.id?.startsWith(prefix) === true)
        .length,
    stop: async () => {
      child.kill();
      await child.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function parseEvent(line: string): LakeEvent {
  const value: unknown = JSON.parse(line);
  if (
    typeof value === "object" &&
    value !== null &&
    "event" in value &&
    typeof value.event === "string" &&
    "id" in value &&
    (typeof value.id === "string" || value.id === null) &&
    "at" in value &&
    typeof value.at === "number"
  )
    return { event: value.event, id: value.id, at: value.at };
  throw new Error(`lakes.ts printed an unexpected line: ${line}`);
}

export const steer = (value: object) => new TextEncoder().encode(JSON.stringify(value));

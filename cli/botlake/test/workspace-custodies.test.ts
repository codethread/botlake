/* oxlint-disable import/max-dependencies -- the application layer, its two ports and the log capture are wired here. */
import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { jsonLines } from "../src/adapters/stderr-logging.ts";
import { workspaceCustodiesLayer } from "../src/application/workspace-custodies.ts";
import { Custody } from "../src/ports/custody.ts";
import { SupervisorEnv } from "../src/ports/supervisor-env.ts";
import { WorkspaceCustodies } from "../src/ports/workspace-custodies.ts";
import { fakeCustody } from "./fakes/custody.ts";
import { TestFailure } from "./fakes/failure.ts";

const alpha = "/workspace/alpha";
const beta = "/workspace/beta";
const root = "/home/processes/a468657b2a0450e746e8e729d5e307985c208c73881831525f10d3d85f674179";

function custodies(
  custody: Layer.Layer<Custody>,
  snapshot: () => Readonly<Record<string, string>> = () => ({}),
) {
  const env = Layer.succeed(SupervisorEnv, { snapshot, change: () => {} });
  const layer = workspaceCustodiesLayer.pipe(Layer.provide(Layer.merge(custody, env)));
  return Effect.runSync(Effect.provide(WorkspaceCustodies, layer));
}

test("reopening a canonical workspace keeps its custody; launches use the current environment", async () => {
  const native = fakeCustody(({ payload }) => payload);
  let env = { PATH: "/first" };
  const custody = custodies(native.layer, () => env);
  const request = (operation: string, bytes?: Uint8Array) =>
    custody.request(alpha, operation, bytes);
  const payload = new TextEncoder().encode('{ "owner": "<&", "key": 9007199254740993 }');
  await Effect.runPromise(
    Effect.gen(function* () {
      const missing = yield* Effect.flip(request("process.get"));
      expect(missing.message).toBe("workspace has no process custody");
      yield* custody.open(alpha);
      expect(yield* request("process.launch", payload)).toEqual(payload);
      yield* custody.open(alpha);
      env = { PATH: "/later" };
      yield* request("process.launch", payload);
      yield* request("process.get");
      expect(native.workspaces.map((w) => w.root)).toEqual([root]);
      const requests = native.workspace(alpha).requests;
      expect(requests.map((r) => r.env)).toEqual([{ PATH: "/first" }, { PATH: "/later" }, {}]);
      expect(requests[2]?.payload).toHaveLength(0);
    }),
  );
});

test("a fault is workspace-local and does not hide active processes; fatal reporting does not stop them", async () => {
  const native = fakeCustody();
  const custody = custodies(native.layer);
  const lines: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* custody.open(alpha);
      yield* custody.open(beta);
      const a = native.workspace(alpha);
      const active = { owner: "opaque", key: "k", handle: "h" };
      const live = { ...active, pid: 723, pgid: 723, stdoutPath: "/stdout", stderrPath: "/stderr" };
      a.active = [active];
      a.live = [live];
      a.fault = "poisoned ledger";
      expect(yield* custody.snapshot).toEqual({
        activeProcesses: { [alpha]: [active] },
        custodyFaults: { [alpha]: a.fault },
      });
      yield* custody.logLive;
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
        expect.objectContaining({ ...live, member: alpha, level: "FATAL" }),
      ]);
      expect(native.workspaces.map((w) => w.shutdownCalls)).toEqual([0, 0]);
      yield* custody.shutdown;
      expect(native.workspaces.map((w) => w.shutdownCalls)).toEqual([1, 1]);
    }).pipe(
      Effect.provide(
        Logger.layer([
          jsonLines((line) => {
            lines.push(line);
          }),
        ]),
      ),
    ),
  );
});

test("no launch or late opener slips behind an in-progress fatal census", async () => {
  const native = fakeCustody(({ payload }) => payload);
  const opening = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const reporting = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<void>();
  const port = Effect.runSync(Custody.pipe(Effect.provide(native.layer)));
  const custody = custodies(
    Layer.succeed(Custody, {
      open: (path) =>
        Effect.gen(function* () {
          if (path !== alpha) {
            opening.resolve();
            yield* Effect.promise(() => opened.promise);
          }
          const inner = yield* port.open(path);
          return {
            ...inner,
            sealAndListLive: Effect.gen(function* () {
              const rows = yield* inner.sealAndListLive;
              reporting.resolve();
              yield* Effect.promise(() => reported.promise);
              return rows;
            }),
          };
        }),
    }),
  );
  await Effect.runPromise(custody.open(alpha));
  const late = Effect.runPromise(Effect.flip(custody.open(beta)));
  await opening.promise;
  const fatal = Effect.runPromise(custody.logLive);
  await reporting.promise;
  try {
    const launch = await Effect.runPromise(
      Effect.flip(custody.request(alpha, "process.launch", new Uint8Array())),
    );
    expect(launch.message).toBe("supervisor is exiting");
    opened.resolve();
    expect((await late).message).toBe("supervisor is exiting");
    expect((await Effect.runPromise(Effect.flip(custody.open("/new")))).message).toBe(
      "supervisor is exiting",
    );
  } finally {
    opened.resolve();
    reported.resolve();
    await fatal;
  }
  expect(native.workspaces.map((w) => w.shutdownCalls)).toEqual([0, 0]);
});

test("one failed native inspection or shutdown does not skip a sibling", async () => {
  const native = fakeCustody();
  const rows = [{ owner: "good", key: "job", handle: "h2" }];
  const port = Effect.runSync(Custody.pipe(Effect.provide(native.layer)));
  const custody = custodies(
    Layer.succeed(Custody, {
      open: (path) =>
        Effect.map(port.open(path), (opened) =>
          path === alpha
            ? {
                ...opened,
                activeProcesses: Effect.fail(new TestFailure("ledger unreadable")),
                shutdown: Effect.fail(new TestFailure("uncertain tree cleanup")),
              }
            : { ...opened, activeProcesses: Effect.succeed(rows) },
        ),
    }),
  );
  const lines: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* custody.open(alpha);
      yield* custody.open(beta);
      expect(yield* custody.snapshot).toEqual({
        activeProcesses: { [beta]: rows },
        custodyFaults: { [alpha]: "reading active processes: ledger unreadable" },
      });
      yield* custody.shutdown;
      expect(native.workspaces[1]?.shutdownCalls).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("uncertain tree cleanup");
    }).pipe(
      Effect.provide(
        Logger.layer([
          jsonLines((line) => {
            lines.push(line);
          }),
        ]),
      ),
    ),
  );
});

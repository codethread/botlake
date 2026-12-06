import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import { fakeCustody } from "../src/adapters/fake-custody.ts";
import { jsonLines } from "../src/application/logging.ts";
import { workspaceCustodies } from "../src/application/workspace-custodies.ts";

const alpha = "/workspace/alpha";
const beta = "/workspace/beta";
const root = "/home/processes/a468657b2a0450e746e8e729d5e307985c208c73881831525f10d3d85f674179";

test("reopening a canonical workspace keeps its ledger; launches use the current environment", async () => {
  const native = fakeCustody(({ payload }) => payload);
  let env = { PATH: "/first" };
  const custody = workspaceCustodies("/home", native, () => env);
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
      const requests = native.workspace(root).requests;
      expect(requests.map((r) => r.env)).toEqual([{ PATH: "/first" }, { PATH: "/later" }, {}]);
      expect(requests[2]?.payload).toHaveLength(0);
    }),
  );
});

test("a fault is workspace-local and does not hide active processes; fatal reporting does not stop them", async () => {
  const native = fakeCustody();
  const custody = workspaceCustodies("/home", native, () => ({}));
  const lines: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* custody.open(alpha);
      yield* custody.open(beta);
      const a = native.workspace(root);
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
  const custody = workspaceCustodies(
    "/home",
    {
      open: (path) =>
        Effect.gen(function* () {
          if (path !== root) {
            opening.resolve();
            yield* Effect.promise(() => opened.promise);
          }
          const ledger = yield* native.open(path);
          return {
            ...ledger,
            sealAndListLive: Effect.gen(function* () {
              const rows = yield* ledger.sealAndListLive;
              reporting.resolve();
              yield* Effect.promise(() => reported.promise);
              return rows;
            }),
          };
        }),
    },
    () => ({}),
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
  const custody = workspaceCustodies(
    "/home",
    {
      open: (path) =>
        Effect.map(native.open(path), (ledger) =>
          path === root
            ? {
                ...ledger,
                activeProcesses: Effect.fail(new Error("ledger unreadable")),
                shutdown: Effect.fail(new Error("uncertain tree cleanup")),
              }
            : { ...ledger, activeProcesses: Effect.succeed(rows) },
        ),
    },
    () => ({}),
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

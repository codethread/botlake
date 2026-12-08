/** Replays lifecycle protocol cases through the member machine and registry. */
import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import {
  apply,
  emptyRegistry,
  hostStatus,
  lakeInfo,
  lakeList,
  lakeStatus,
  member,
  memberResult,
  type Registry,
  type RegistryEvent,
  resolve,
  status,
} from "../../src/domain/lake/registry.ts";
import { decodeUnary, errorFrame, frame } from "../../src/domain/wire/client.ts";
import type { FrameValue } from "../../src/domain/wire/frames.ts";
import { decodeLakeReply, encodeActivate, encodeDrain } from "../../src/domain/wire/lake.ts";
import { expectProtocol } from "../wire/protocol.ts";
import { lossless } from "../wire/support.ts";
import { controls, frames, observation, wireReply } from "./protocol-vectors.ts";
import { bytes, reply, text } from "./support.ts";

// -- Lifecycle through the registry --

type Command = ReturnType<typeof apply>["step"]["commands"][number];

interface Lake {
  registry: Registry;
  controls: unknown[];
  settled: Command[];
}

function lake(): Lake {
  return { registry: emptyRegistry, controls: [], settled: [] };
}

/** Applies events to one member, recording control lines as Go's vectors write them. */
function feed(state: Lake, path: string, events: readonly RegistryEvent[]): void {
  for (const event of events) {
    const result = apply(state.registry, path, event);
    state.registry = result.registry;
    for (const command of result.step.commands) {
      if (command.type === "activate")
        state.controls.push(control(encodeActivate(command.generation)));
      if (command.type === "drain")
        state.controls.push(
          control(encodeDrain(command.generation, command.reason, command.finishMs)),
        );
      if (command.type === "settle") state.settled.push(command);
    }
  }
}

function control(line: Uint8Array): unknown {
  return JSON.parse(text(line));
}

const identity = (path: string) => path;

const parityCore = "0.0.0-parity";

function startEvents(
  path: string,
  workspaceName: string,
  generation: string,
  pid: number,
  overrides: Partial<ReturnType<typeof reply>> = {},
): RegistryEvent[] {
  return [
    { type: "START", env: null },
    { type: "SPAWNED", generation, pid },
    {
      type: "REPLY",
      generation,
      reply: reply({
        kind: "prepared",
        generation,
        wireVersion: 1,
        name: workspaceName,
        coreVersion: parityCore,
        ...overrides,
      }),
    },
    { type: "ACTIVATED", generation },
    {
      type: "REPLY",
      generation,
      reply: reply({
        kind: "ready",
        generation,
        info: bytes(JSON.stringify({ name: workspaceName, coreVersion: parityCore, path })),
      }),
    },
  ];
}

function ok(result: FrameValue): string {
  return text(frame({ ok: true, result }));
}

function publishedAt(registry: Registry, path: string) {
  const published = member(registry, path);
  if (published === undefined) throw new Error(`${path} is not published`);
  return published;
}

describe("lifecycle vectors", () => {
  test.each(["stop", "restart"] as const)(
    "%s-drain: status, controls, result and after",
    (reason) => {
      const name = `${reason}-drain`;
      const recorded = observation(`${reason}-drain`);
      const path = `@parity:root/${name}`;
      const state = lake();
      const first = reason === "stop" ? "@parity:id-14" : "@parity:id-15";
      feed(state, path, startEvents(path, name, first, reason === "stop" ? 1 : 2));
      const before = publishedAt(state.registry, path);
      expectProtocol([ok(lakeStatus(before))], frames(recorded["before"]));

      feed(state, path, [
        reason === "stop" ? { type: "STOP", reason } : { type: "RESTART", env: null },
        { type: "REPLY", generation: first, reply: reply({ kind: "stopped", generation: first }) },
        { type: "EXIT", generation: first, status: { code: 0, signal: null } },
      ]);
      if (reason === "restart")
        feed(state, path, startEvents(path, name, "@parity:id-16", 3).slice(1));
      expect(state.controls).toEqual(controls(recorded));
      expect(state.settled.at(-1)).toMatchObject({ operation: reason, outcome: { ok: true } });

      // A stop answers with the member it resolved, a restart with the replacement.
      const answered = reason === "stop" ? before : publishedAt(state.registry, path);
      expect(answered.generation).toBe(reason === "stop" ? first : "@parity:id-16");
      expectProtocol([ok(memberResult(answered))], frames(recorded["action"]));

      const after = resolve(state.registry, name, "", identity);
      expectProtocol(
        [Result.isSuccess(after) ? ok(lakeStatus(after.success)) : text(errorFrame(after.failure))],
        frames(recorded["after"]),
      );
    },
  );

  test("lake-death-mid-stream: one replacement, published with a new pid", () => {
    const recorded = observation("lake-death-mid-stream");
    const path = "@parity:root/crash";
    const state = lake();
    feed(state, path, startEvents(path, "crash", "@parity:id-17", 4));
    expectProtocol([ok(lakeStatus(publishedAt(state.registry, path)))], frames(recorded["before"]));
    feed(state, path, [
      { type: "EXIT", generation: "@parity:id-17", status: { code: 23, signal: null } },
      ...startEvents(path, "crash", "@parity:id-18", 5).slice(1),
    ]);
    expectProtocol([ok(lakeStatus(publishedAt(state.registry, path)))], frames(recorded["after"]));
    expect(state.controls).toEqual(controls(recorded));
    expect(state.settled.at(-1)).toMatchObject({ operation: "recovery", outcome: { ok: true } });
  });

  test("duplicate-name: refused before activate; listing sorted by path", () => {
    const recorded = observation("duplicate-name");
    const state = lake();
    for (const [index, workspaceName] of ["restart-drain", "relay", "crash", "owner"].entries())
      feed(
        state,
        `@parity:root/${workspaceName}`,
        startEvents(`@parity:root/${workspaceName}`, workspaceName, `g${index}`, index + 1),
      );
    const controlsBefore = state.controls.length;
    feed(
      state,
      "@parity:root/duplicate",
      startEvents("@parity:root/duplicate", "owner", "dup", 9).slice(0, 3),
    );
    feed(state, "@parity:root/duplicate", [
      { type: "EXIT", generation: "dup", status: { code: null, signal: "SIGKILL" } },
    ]);
    expect(state.controls.length - controlsBefore).toBe(controls(recorded).length);
    const outcome = state.settled.at(-1);
    expectProtocol(
      outcome?.type === "settle" && !outcome.outcome.ok
        ? [text(errorFrame(outcome.outcome.message))]
        : [],
      frames(recorded),
    );
    expectProtocol([ok(lakeList(state.registry))], frames(recorded["members"]));
  });

  test("incompatible-lake-wire-version: refused and never resolvable", () => {
    const recorded = observation("incompatible-lake-wire-version");
    const path = "@parity:root/incompatible";
    const state = lake();
    feed(state, path, startEvents(path, "incompatible", "g", 1, { wireVersion: 2 }).slice(0, 3));
    feed(state, path, [
      { type: "EXIT", generation: "g", status: { code: null, signal: "SIGKILL" } },
    ]);
    expect(state.controls).toEqual(controls(recorded));
    const outcome = state.settled.at(-1);
    expectProtocol(
      outcome?.type === "settle" && !outcome.outcome.ok
        ? [text(errorFrame(outcome.outcome.message))]
        : [],
      frames(recorded),
    );
    const resolved = resolve(state.registry, "incompatible", "", identity);
    expectProtocol(
      [text(errorFrame(Result.isFailure(resolved) ? resolved.failure : ""))],
      frames(recorded["resolved"]),
    );
  });

  test("lease-already-owned: the host's refusal is the start's failure", () => {
    const recorded = observation("lease-already-owned");
    const state = lake();
    feed(state, "@parity:root/owner", [
      { type: "START", env: null },
      { type: "SPAWN_FAILED", message: "lake database is already owned by another supervisor" },
    ]);
    const outcome = state.settled.at(-1);
    expectProtocol(
      outcome?.type === "settle" && !outcome.outcome.ok
        ? [text(errorFrame(outcome.outcome.message))]
        : [],
      frames(recorded),
    );
    expectProtocol([ok(lakeList(state.registry))], frames(recorded["members"]));
  });

  test("stop-cleanup-failure: the runner error is rendered as JSON", () => {
    const recorded = observation("stop-cleanup-failure");
    const path = "@parity:root/cleanup";
    const state = lake();
    feed(state, path, startEvents(path, "cleanup", "@parity:id-19", 1));
    feed(state, path, [
      { type: "STOP", reason: "stop" },
      {
        type: "REPLY",
        generation: "@parity:id-19",
        reply: reply({
          kind: "failed",
          generation: "@parity:id-19",
          phase: "drain",
          error: bytes('{"type":"error","code":"runtime","message":"cleanup-boom","details":null}'),
        }),
      },
      { type: "EXIT", generation: "@parity:id-19", status: { code: 1, signal: null } },
    ]);
    expect(state.controls).toEqual(controls(recorded));
    const outcome = state.settled.at(-1);
    expect(
      outcome?.type === "settle" && !outcome.outcome.ok
        ? `error [botlake]: ${outcome.outcome.message}\n`
        : "",
    ).toBe(
      'error [botlake]: lake drain failed: {"type":"error","code":"runtime","message":"cleanup-boom","details":null}\n',
    );
    const after = resolve(state.registry, "cleanup", "", identity);
    expectProtocol(
      [text(errorFrame(Result.isFailure(after) ? after.failure : ""))],
      frames(recorded["resolved"]),
    );
  });
});

describe("wire projections", () => {
  const path = "@parity:root/wire";
  const facts = {
    pid: 1,
    botlakeVersion: "0.3.4",
    runtimeVersion: "1.0.0-test",
    supervisorBuildId: "@parity:build",
    addonPath: "/addon.node",
  };
  const custody = { activeProcesses: {}, custodyFaults: {} };
  const state = lake();
  feed(state, path, startEvents(path, "wire", "g", 2, { coreVersion: "0.7.6" }).slice(0, 4));
  feed(state, path, [
    {
      type: "REPLY",
      generation: "g",
      // The runner chooses the member order and escaping.
      reply: reply({
        kind: "ready",
        generation: "g",
        info: bytes(
          `{"path":"${path}","name":"wire","packageJson":"${path}/.botlake/package.json","configPath":"${path}/.botlake/lake.ts","coreVersion":"0.7.6","lakeWireVersion":1,"extensions":[]}`,
        ),
      }),
    },
  ]);

  test("status-empty", () => {
    expectProtocol(ok(status(emptyRegistry, facts, custody)), wireReply("status-empty"));
  });
  test("status", () => {
    expectProtocol(ok(status(state.registry, facts, custody)), wireReply("status"));
  });
  test("lake-list", () => {
    expectProtocol(ok(lakeList(state.registry)), wireReply("lake-list"));
  });
  test("lake-resolve, lake-start and lake-stop", () => {
    const resolved = resolve(state.registry, path, "", identity);
    if (Result.isFailure(resolved)) throw new Error(resolved.failure);
    for (const name of ["lake-resolve", "lake-start", "lake-stop"] as const)
      expectProtocol(ok(memberResult(resolved.success)), wireReply(name));
  });
  test("lake-status", () => {
    expectProtocol(ok(lakeStatus(publishedAt(state.registry, path))), wireReply("lake-status"));
  });
  test("lake-info retains the ready metadata", () => {
    expectProtocol(ok(lakeInfo(publishedAt(state.registry, path))), wireReply("lake-info"));
  });
  test("host-status", () => {
    expectProtocol(ok(hostStatus(state.registry)), wireReply("host-status"));
  });
});

test("lake-info forwards the exact ready metadata even with out-of-range numbers", () => {
  const state = lake();
  const path = "/w/lossless";
  feed(state, path, startEvents(path, "lossless", "g", 7).slice(0, 4));
  const info = `{"path":"${path}","name":"lossless","coreVersion":"${parityCore}", "metadata":${lossless}}`;
  const ready = Result.getOrThrow(
    decodeLakeReply(bytes(`{"v":1,"kind":"ready","generation":"g","info":${info}}`)),
  );
  feed(state, path, [{ type: "REPLY", generation: "g", reply: ready }]);
  const outbound = frame({ ok: true, result: lakeInfo(publishedAt(state.registry, path)) });
  expect(Result.getOrThrow(decodeUnary(outbound)).result).toEqual(bytes(info));
});

/** The member machine as transition tables over pure `step`. */
import { describe, expect, test } from "bun:test";

import {
  admittance,
  createMember,
  isAdmitting,
  isPublished,
  type MemberEvent,
} from "../../src/domain/lake/member.ts";
import { supportsEarlyStreamRevocation } from "../../src/domain/lake/stream-revocation.ts";
import {
  bytes,
  clean,
  drive,
  exit,
  lakeReply,
  path,
  prepared,
  ready,
  readyMember,
  settled,
  types,
} from "./support.ts";

const start: MemberEvent = { type: "START", env: { A: "1" } };
const spawned = (generation = "g1", pid = 101): MemberEvent => ({
  type: "SPAWNED",
  generation,
  pid,
});
const activated = (generation = "g1"): MemberEvent => ({ type: "ACTIVATED", generation });

describe("startup", () => {
  test("handshake commands, in order, publish only on ready", () => {
    const driven = drive([start, spawned(), prepared(), activated(), ready()]);
    expect(driven.steps).toEqual([
      [{ type: "spawn", env: { A: "1" }, operation: "start" }],
      [{ type: "arm", generation: "g1", deadline: "startup", ms: 15_000 }],
      [{ type: "activate", generation: "g1" }],
      [],
      [
        { type: "publish", path },
        { type: "settle", operation: "start", outcome: { ok: true } },
      ],
    ]);
    expect(driven.snapshot.value).toBe("ready");
    expect(isPublished(driven.snapshot)).toBe(true);
    expect(isAdmitting(driven.snapshot)).toBe(true);
  });

  test("the ready reply may overtake the activate write", () => {
    const driven = drive([start, spawned(), prepared(), ready(), activated()]);
    expect(driven.snapshot.value).toBe("ready");
    expect(driven.accepted).toEqual([true, true, true, true, false]);
  });

  test("no state before ready is published", () => {
    let snapshot = createMember(path);
    for (const event of [start, spawned(), prepared(), activated()]) {
      snapshot = drive([event], snapshot).snapshot;
      expect(isPublished(snapshot)).toBe(false);
    }
  });

  const failures: [string, MemberEvent[], string][] = [
    [
      "prepared failed",
      [
        lakeReply("g1", {
          kind: "failed",
          phase: "prepare",
          error: bytes('{"code":"x","n":5000}'),
        }),
      ],
      'lake prepare failed: {"code":"x","n":5000}',
    ],
    [
      "incompatible wire version",
      [prepared("g1", { wireVersion: 2 })],
      "incompatible lake wire protocol: supervisor lakeWireVersion=1, lake lakeWireVersion=2 (frame v=1); install compatible supervisor and @botlake/core versions",
    ],
    [
      "prepared for another generation",
      [prepared("g1", { generation: "g0" })],
      "lake returned an incompatible prepared handshake",
    ],
    [
      "wrong kind first",
      [lakeReply("g1", { kind: "stopped", wireVersion: 1 })],
      "lake returned an incompatible prepared handshake",
    ],
    [
      "invalid name",
      [prepared("g1", { name: "9 " })],
      `invalid workspace name ${JSON.stringify("9\u2028")}`,
    ],
    ["name taken", [prepared("g1", {}, true)], "duplicate workspace name: alpha"],
    [
      "reply channel ended before prepared",
      [{ type: "REPLY_END", generation: "g1", error: undefined }],
      "lake exited before prepared: EOF",
    ],
    [
      "startup deadline before prepared",
      [{ type: "DEADLINE", generation: "g1", deadline: "startup" }],
      "lake startup timed out before prepared",
    ],
    [
      "ready failed",
      [prepared(), lakeReply("g1", { kind: "failed", phase: "activate", error: undefined })],
      "lake activate failed: null",
    ],
    [
      "ready metadata mismatch",
      [prepared(), ready("g1", { name: "alpha", coreVersion: "9", path })],
      "lake ready metadata does not match prepared handshake",
    ],
    [
      "ready for another generation",
      [prepared(), activated(), lakeReply("g1", { kind: "ready", generation: "g9" })],
      "lake returned an invalid ready handshake",
    ],
    [
      "activate write failed",
      [prepared(), { type: "ACTIVATE_FAILED", generation: "g1", message: "EPIPE" }],
      "EPIPE",
    ],
    [
      "reply read error before ready",
      [prepared(), { type: "REPLY_END", generation: "g1", error: "line too long" }],
      "lake exited before ready: line too long",
    ],
    [
      "startup deadline before ready",
      [prepared(), activated(), { type: "DEADLINE", generation: "g1", deadline: "startup" }],
      "lake startup timed out before ready",
    ],
  ];
  test.each(failures)("%s: kill, then report once exited", (_, events, message) => {
    const driven = drive([start, spawned(), ...events]);
    expect(driven.snapshot.value).toBe("abortingStart");
    expect(driven.steps.at(-1)).toContainEqual({ type: "kill", generation: "g1" });
    const finished = drive([exit("g1", { code: null, signal: "SIGKILL" })], driven.snapshot);
    expect(finished.snapshot.value).toBe("failed");
    expect(finished.steps[0]).toEqual([
      { type: "discard", generation: "g1" },
      { type: "settle", operation: "start", outcome: { ok: false, message } },
    ]);
  });

  test("spawn failure reports the host's message without kill or discard", () => {
    const driven = drive([
      start,
      { type: "SPAWN_FAILED", message: "lake database is already owned by another supervisor" },
    ]);
    expect(driven.snapshot.value).toBe("failed");
    expect(driven.steps[1]).toEqual([
      {
        type: "settle",
        operation: "start",
        outcome: { ok: false, message: "lake database is already owned by another supervisor" },
      },
    ]);
  });
});

describe("ready versus exit race", () => {
  test("ready then exit: published, then one replacement with the captured env", () => {
    const driven = drive([exit("g1", { code: 1, signal: null })], readyMember());
    expect(driven.snapshot.value).toBe("recovering");
    expect(driven.steps[0]).toEqual([
      { type: "withdraw", path },
      { type: "discard", generation: "g1" },
      { type: "spawn", env: { A: "1" }, operation: "recovery" },
    ]);
    expect(driven.snapshot.context.recoveries).toBe(1);
    expect(driven.snapshot.context.lastExit).toEqual({ code: 1, signal: null });
    expect(isPublished(driven.snapshot)).toBe(false);
  });

  test("exit then ready: never published, the late ready is dropped", () => {
    const driven = drive([
      start,
      spawned(),
      prepared(),
      activated(),
      exit("g1", { code: 1, signal: null }),
      ready(),
    ]);
    expect(driven.snapshot.value).toBe("failed");
    expect(driven.accepted.at(-1)).toBe(false);
    expect(types(driven).flat()).not.toContain("publish");
    expect(settled(driven)).toEqual({
      type: "settle",
      operation: "start",
      outcome: { ok: false, message: "lake exited before ready: exit status 1" },
    });
  });

  test("exit during shutdown removes the member without a replacement", () => {
    const driven = drive([exit("g1", clean, false)], readyMember());
    expect(driven.snapshot.value).toBe("stopped");
    expect(types(driven)).toEqual([["withdraw", "discard"]]);
  });
});

describe("stale facts", () => {
  test("an exit or deadline of a replaced generation is dropped", () => {
    const restarted = drive(
      [
        { type: "RESTART", env: { B: "2" } },
        lakeReply("g1", { kind: "stopped" }),
        exit("g1"),
        exit("g1", { code: null, signal: "SIGKILL" }),
        spawned("g2", 202),
        exit("g1", { code: 1, signal: null }),
        { type: "DEADLINE", generation: "g1", deadline: "stop" },
        prepared("g2"),
      ],
      readyMember(),
    );
    expect(types(restarted)).toEqual([
      ["closeAdmission", "arm", "drain", "arm"],
      [],
      ["withdraw", "discard", "spawn"],
      [],
      ["arm"],
      [],
      [],
      ["activate"],
    ]);
    expect(restarted.accepted).toEqual([true, true, true, false, true, false, false, true]);
    expect(restarted.steps[2]?.at(-1)).toEqual({
      type: "spawn",
      env: { B: "2" },
      operation: "restart",
    });
    expect(restarted.snapshot.value).toBe("activating");
  });

  test("a startup deadline that fires once ready, or while draining, is dropped", () => {
    const deadline: MemberEvent = { type: "DEADLINE", generation: "g1", deadline: "startup" };
    const driven = drive([deadline, { type: "STOP", reason: "stop" }, deadline], readyMember());
    expect(driven.accepted).toEqual([false, true, false]);
    expect(driven.snapshot.value).toBe("draining");
  });
});

describe("failed recovery is not retried", () => {
  test.each<[string, MemberEvent[]]>([
    ["spawn failure", [{ type: "SPAWN_FAILED", message: "no bun" }]],
    [
      "handshake failure",
      [spawned("g2"), { type: "REPLY_END", generation: "g2", error: undefined }, exit("g2")],
    ],
    [
      "startup deadline",
      [spawned("g2"), { type: "DEADLINE", generation: "g2", deadline: "startup" }, exit("g2")],
    ],
  ])("%s", (_, events) => {
    const driven = drive([exit("g1", { code: 1, signal: null }), ...events], readyMember());
    expect(driven.snapshot.value).toBe("failed");
    expect(
      types(driven)
        .flat()
        .filter((type) => type === "spawn"),
    ).toHaveLength(1);
    const outcome = settled(driven);
    expect(outcome).toMatchObject({
      type: "settle",
      operation: "recovery",
      outcome: { ok: false },
    });
    expect(isPublished(driven.snapshot)).toBe(false);
  });
});

describe("admission and drain", () => {
  test("only Core versions with early revocation can hold the upstream open", () => {
    const supports = (version: string | undefined) =>
      supportsEarlyStreamRevocation(version, (left, right) => Bun.semver.order(left, right));
    for (const version of [
      undefined,
      "",
      "development",
      "0.7.5",
      "0.8.0-dev",
      "0.8.1-not!semver",
      "0.8.1-",
      "0.8.1+",
      "0.8.1-01",
      "0.08.1",
      "0.8.1 ",
    ])
      expect(supports(version)).toBe(false);
    for (const version of ["0.8.1-dev", "0.8.1-rc.1", "0.8.1+local", "0.8.1", "0.8.2-rc.1"])
      expect(supports(version)).toBe(true);
  });

  test("ready admits; the drain closes admission before it is written", () => {
    const idle = readyMember();
    expect(admittance(idle, "g1")).toEqual({ admitted: true });
    const driven = drive(
      [
        { type: "STOP", reason: "stop" },
        { type: "DEADLINE", generation: "old", deadline: "drain" },
        { type: "DEADLINE", generation: "g1", deadline: "drain" },
      ],
      idle,
    );
    expect(driven.steps).toEqual([
      [
        { type: "closeAdmission", generation: "g1", reason: "stop" },
        { type: "arm", generation: "g1", deadline: "drain", ms: 5000 },
        { type: "drain", generation: "g1", reason: "stop", finishMs: 5000 },
        { type: "arm", generation: "g1", deadline: "stop", ms: 10_000 },
      ],
      [],
      [{ type: "expireRelays", generation: "g1" }],
    ]);
    expect(isAdmitting(driven.snapshot)).toBe(false);
    expect(isPublished(driven.snapshot)).toBe(true);
  });

  test.each([
    ["stop", { type: "STOP", reason: "stop" }],
    ["restart", { type: "RESTART", env: null }],
  ] as const)("every published draining state refuses with the %s reason", (reason, request) => {
    const states = [
      ["draining", [request]],
      ["awaitingStopExit", [request, lakeReply("g1", { kind: "stopped" })]],
      ["forcingStop", [request, { type: "DEADLINE", generation: "g1", deadline: "stop" } as const]],
    ] as const;
    for (const [state, events] of states) {
      const driven = drive([...events], readyMember());
      expect(driven.snapshot.value).toBe(state);
      expect(admittance(driven.snapshot, "g1")).toEqual({ admitted: false, reason });
    }
  });

  test("a generation that is not the current one, or an unpublished member, has no door", () => {
    expect(admittance(readyMember(), "g0")).toBeUndefined();
    expect(admittance(readyMember(), "")).toBeUndefined();
    const starting = drive([start, spawned()]);
    expect(admittance(starting.snapshot, "g1")).toBeUndefined();
    const stopped = drive(
      [{ type: "STOP", reason: "stop" }, lakeReply("g1", { kind: "stopped" }), exit()],
      readyMember(),
    );
    expect(admittance(stopped.snapshot, "g1")).toBeUndefined();
  });
});

describe("stop", () => {
  const stop: MemberEvent = { type: "STOP", reason: "stop" };
  const outcomes: [string, MemberEvent[], "stopped" | "failed", string | undefined][] = [
    [
      "stopped, then clean exit",
      [lakeReply("g1", { kind: "stopped" }), exit()],
      "stopped",
      undefined,
    ],
    [
      "end-of-file, then clean exit",
      [{ type: "REPLY_END", generation: "g1", error: undefined }, exit()],
      "stopped",
      undefined,
    ],
    [
      "exit before the stopped reply",
      [exit(), lakeReply("g1", { kind: "stopped" })],
      "stopped",
      undefined,
    ],
    [
      "drain failed",
      [
        lakeReply("g1", {
          kind: "failed",
          phase: "drain",
          error: bytes('{"type":"error","code":"runtime","message":"cleanup-boom","details":null}'),
        }),
        exit("g1", { code: 1, signal: null }),
      ],
      "failed",
      'lake drain failed: {"type":"error","code":"runtime","message":"cleanup-boom","details":null}',
    ],
    [
      "unclean exit after stopped",
      [lakeReply("g1", { kind: "stopped" }), exit("g1", { code: 3, signal: null })],
      "failed",
      "lake exited during stop: exit status 3",
    ],
    [
      "exit forced by the host after stopped",
      [lakeReply("g1", { kind: "stopped" }), exit("g1", { code: null, signal: "SIGKILL" })],
      "failed",
      "lake exited during stop: signal: SIGKILL",
    ],
    [
      "stop deadline",
      [
        { type: "DEADLINE", generation: "g1", deadline: "stop" },
        exit("g1", { code: null, signal: "SIGKILL" }),
      ],
      "failed",
      "lake shutdown timed out",
    ],
    [
      "unexpected reply",
      [lakeReply("g1", { kind: "ready" }), exit("g1", { code: null, signal: "SIGKILL" })],
      "failed",
      "invalid lake stop message: ready",
    ],
    [
      "reply read error",
      [
        { type: "REPLY_END", generation: "g1", error: "bad frame" },
        exit("g1", { code: null, signal: "SIGKILL" }),
      ],
      "failed",
      "bad frame",
    ],
  ];
  test.each(outcomes)("%s", (_, events, state, message) => {
    const driven = drive([stop, ...events], readyMember());
    expect(driven.snapshot.value).toBe(state);
    expect(driven.steps.at(-1)?.slice(0, 2)).toEqual([
      { type: "withdraw", path },
      { type: "discard", generation: "g1" },
    ]);
    expect(settled(driven)).toEqual({
      type: "settle",
      operation: "stop",
      outcome: message === undefined ? { ok: true } : { ok: false, message },
    });
  });

  test("a reply-channel end seen while ready is the drain's verdict", () => {
    const driven = drive(
      [{ type: "REPLY_END", generation: "g1", error: undefined }, stop, exit()],
      readyMember(),
    );
    expect(driven.steps[1]?.map((command) => command.type)).toEqual([
      "closeAdmission",
      "arm",
      "drain",
      "arm",
    ]);
    expect(settled(driven)).toMatchObject({ outcome: { ok: true } });
  });

  test("a restart whose drain fails starts no replacement", () => {
    const driven = drive(
      [
        { type: "RESTART", env: null },
        lakeReply("g1", { kind: "failed", phase: "drain", error: bytes("null") }),
        exit("g1", { code: 1, signal: null }),
      ],
      readyMember(),
    );
    expect(types(driven).flat()).not.toContain("spawn");
    expect(settled(driven)).toEqual({
      type: "settle",
      operation: "restart",
      outcome: { ok: false, message: "lake drain failed: null" },
    });
  });

  test("a restart settles when its replacement is ready", () => {
    const driven = drive(
      [
        { type: "RESTART", env: null },
        lakeReply("g1", { kind: "stopped" }),
        exit(),
        spawned("g2", 202),
        prepared("g2"),
        ready("g2"),
      ],
      readyMember(),
    );
    expect(driven.snapshot.value).toBe("ready");
    expect(driven.snapshot.context).toMatchObject({ generation: "g2", pid: 202, env: null });
    expect(settled(driven)).toEqual({
      type: "settle",
      operation: "restart",
      outcome: { ok: true },
    });
  });

  test("a ready member reports its reply error once and remembers it for stop", () => {
    const error = { type: "REPLY_END", generation: "g1", error: "read: connection reset" } as const;
    const driven = drive([{ ...error, generation: "stale" }, error, error], readyMember());
    expect(driven.steps).toEqual([
      [],
      [
        {
          type: "anomaly",
          generation: "g1",
          message: "lake reply channel failed while ready",
          error: error.error,
        },
      ],
      [],
    ]);
    expect(driven.snapshot.value).toBe("ready");
    expect(driven.snapshot.context.path).toBe(path);
    const stopped = drive([{ type: "STOP", reason: "stop" }, exit()], driven.snapshot);
    expect(settled(stopped)).toEqual({
      type: "settle",
      operation: "stop",
      outcome: { ok: false, message: error.error },
    });
  });

  test("an unexpected reply while ready is logged and changes nothing", () => {
    const driven = drive([lakeReply("g1", { kind: "prepared" })], readyMember());
    expect(driven.steps[0]).toEqual([
      { type: "anomaly", generation: "g1", message: 'lake sent "prepared" while ready' },
    ]);
    expect(driven.snapshot.value).toBe("ready");
  });
});

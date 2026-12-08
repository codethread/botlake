/** Registry visibility, Go's route rule, and the shared workspace and environment rules. */
import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import { envChangeResult, validateEnvChange } from "../../src/domain/env.ts";
import {
  apply,
  beginShutdown,
  emptyRegistry,
  hostStatus,
  member,
  published,
  type Registry,
  type RegistryEvent,
  resolve,
} from "../../src/domain/lake/registry.ts";
import {
  isWorkspaceName,
  runtimeScriptCandidates,
  runtimeScriptUnavailable,
} from "../../src/domain/lake/workspace.ts";
import { frame } from "../../src/domain/wire/client.ts";
import { expectProtocol } from "../wire/protocol.ts";
import { wireReply } from "./protocol-vectors.ts";
import { bytes, reply, text } from "./support.ts";

function feed(registry: Registry, path: string, events: readonly RegistryEvent[]) {
  let current = registry;
  for (const event of events) current = apply(current, path, event).registry;
  return current;
}

function started(
  path: string,
  name: string,
  generation: string,
  coreVersion = "1",
): RegistryEvent[] {
  return [
    { type: "START", env: null },
    { type: "SPAWNED", generation, pid: 7 },
    {
      type: "REPLY",
      generation,
      reply: reply({ kind: "prepared", generation, wireVersion: 1, name, coreVersion }),
    },
    {
      type: "REPLY",
      generation,
      reply: reply({
        kind: "ready",
        generation,
        info: bytes(JSON.stringify({ name, coreVersion, path })),
      }),
    },
  ];
}

const identity = (path: string) => path;

describe("visibility", () => {
  test("only published members are visible; failed ones stay for inspection", () => {
    let registry = feed(emptyRegistry, "/a", started("/a", "a", "g").slice(0, 3));
    expect(member(registry, "/a")).toBeUndefined();
    expect(published(registry)).toEqual([]);
    expect(Result.isFailure(resolve(registry, "a", "", identity))).toBe(true);
    registry = feed(registry, "/a", [
      { type: "EXIT", generation: "g", status: { code: 1, signal: null } },
    ]);
    expect(registry.members.get("/a")?.value).toBe("failed");
    expect(published(registry)).toEqual([]);
  });

  test("a draining member stays visible until it exits, then is forgotten", () => {
    let registry = feed(emptyRegistry, "/a", started("/a", "a", "g"));
    registry = feed(registry, "/a", [{ type: "STOP", reason: "stop" }]);
    expect(member(registry, "/a")?.name).toBe("a");
    registry = feed(registry, "/a", [
      { type: "REPLY_END", generation: "g", error: undefined },
      { type: "EXIT", generation: "g", status: { code: 0, signal: null } },
    ]);
    expect(registry.members.has("/a")).toBe(false);
  });

  test("a rejected event leaves the registry untouched", () => {
    const registry = feed(emptyRegistry, "/a", started("/a", "a", "g"));
    expect(apply(registry, "/a", { type: "ACTIVATED", generation: "old" }).registry).toBe(registry);
  });

  test("during shutdown starts and restarts are refused; stops proceed", () => {
    const registry = beginShutdown(feed(emptyRegistry, "/a", started("/a", "a", "g")));
    for (const event of [
      { type: "START", env: null },
      { type: "RESTART", env: null },
    ] as const) {
      const refused = apply(registry, event.type === "START" ? "/b" : "/a", event);
      expect(refused.step).toMatchObject({ accepted: false, commands: [] });
      expect(refused.registry).toBe(registry);
    }
    expect(apply(registry, "/a", { type: "STOP", reason: "stop" }).step.accepted).toBe(true);
  });

  test("during shutdown an exit removes the member without a replacement", () => {
    const registry = beginShutdown(feed(emptyRegistry, "/a", started("/a", "a", "g")));
    const result = apply(registry, "/a", {
      type: "EXIT",
      generation: "g",
      status: { code: 1, signal: null },
    });
    expect(result.step.commands.map((command) => command.type)).toEqual(["withdraw", "discard"]);
    expect(result.registry.members.has("/a")).toBe(false);
  });

  test("listings sort by UTF-8 bytes; host-status reports the first", () => {
    let registry = emptyRegistry;
    for (const [path, name, core] of [
      ["/\u{1F600}", "emoji", "3"],
      ["/Ａ", "fullwidth", "2"],
      ["/b", "b", "1"],
    ] as const)
      registry = feed(registry, path, started(path, name, path, core));
    expect(published(registry).map((found) => found.path)).toEqual(["/b", "/Ａ", "/\u{1F600}"]);
    expect(hostStatus(registry)).toEqual({ coreVersion: "1", members: 3 });
  });
});

describe("name collision", () => {
  test("a prepared name owned by another published member is refused before activate", () => {
    const registry = feed(emptyRegistry, "/a", started("/a", "shared", "g1"));
    const result = apply(feed(registry, "/b", started("/b", "shared", "g2").slice(0, 2)), "/b", {
      type: "REPLY",
      generation: "g2",
      reply: reply({
        kind: "prepared",
        generation: "g2",
        wireVersion: 1,
        name: "shared",
        coreVersion: "1",
      }),
    });
    expect(result.step.commands).toEqual([{ type: "kill", generation: "g2" }]);
    expect(result.step.snapshot.context.failure).toBe("duplicate workspace name: shared");
  });

  test("a member's own name does not collide with itself on restart", () => {
    let registry = feed(emptyRegistry, "/a", started("/a", "a", "g1"));
    registry = feed(registry, "/a", [
      { type: "RESTART", env: null },
      { type: "REPLY_END", generation: "g1", error: undefined },
      { type: "EXIT", generation: "g1", status: { code: 0, signal: null } },
      ...started("/a", "a", "g2").slice(1),
    ]);
    expect(member(registry, "/a")?.generation).toBe("g2");
  });

  test("a starting member's name is not reserved", () => {
    const registry = feed(emptyRegistry, "/a", started("/a", "shared", "g1").slice(0, 3));
    const other = feed(registry, "/b", started("/b", "shared", "g2"));
    expect(member(other, "/b")?.name).toBe("shared");
  });
});

describe("resolve", () => {
  const registry = feed(
    feed(emptyRegistry, "/w/alpha", started("/w/alpha", "beta", "g1")),
    "/w/beta",
    started("/w/beta", "gamma", "g2"),
  );
  const canonical = (path: string) =>
    path.startsWith("/w/") ? path.replace(/\/$/u, "") : undefined;

  test.each<[string, string, string | undefined]>([
    ["beta", "", "/w/alpha"],
    ["gamma", "/elsewhere", "/w/beta"],
    ["/w/beta", "", "/w/beta"],
    ["beta/", "/w", "/w/beta"],
    ["./beta", "/w", "/w/beta"],
    ["alpha", "/w", "/w/alpha"],
    [".", "/w/alpha", "/w/alpha"],
    ["..", "/w/alpha/x", "/w/alpha"],
    ["", "/w/beta", "/w/beta"],
    ["missing", "/w", undefined],
    ["/w/none", "", undefined],
  ])("%j from %j", (target, cwd, expected) => {
    const resolved = resolve(registry, target, cwd, canonical);
    expect(Result.isSuccess(resolved) ? resolved.success.path : resolved.failure).toBe(
      expected ?? `unknown workspace: ${target}`,
    );
  });

  test("a name wins over a relative path of the same spelling", () => {
    expect(Result.map(resolve(registry, "beta", "/w", canonical), (found) => found.path)).toEqual(
      Result.succeed("/w/alpha"),
    );
  });
});

describe("workspace rules", () => {
  test.each([
    ["a", true],
    ["A-b_9", true],
    ["9a", false],
    ["", false],
    ["a.b", false],
    ["é", false],
  ] as const)("name %j", (name, valid) => {
    expect(isWorkspaceName(name)).toBe(valid);
  });

  test("runtime scripts: the lake package first, then the hoisted root", () => {
    expect(runtimeScriptCandidates("/w", "runner")).toEqual([
      "/w/.botlake/node_modules/@botlake/core/src/runtime/runner.ts",
      "/w/node_modules/@botlake/core/src/runtime/runner.ts",
    ]);
    expect(runtimeScriptUnavailable("runner")).toBe(
      "lake runner is unavailable from the workspace install: install @botlake/core in .botlake or the workspace root",
    );
  });
});

describe("environment changes", () => {
  const nameRule = "environment variable name must be nonempty and contain neither '=' nor NUL";
  test.each<["env-add" | "env-remove", string, string | undefined, string | undefined]>([
    ["env-add", "", "v", nameRule],
    ["env-add", "A=B", "v", nameRule],
    ["env-remove", "A\0", undefined, nameRule],
    [
      "env-add",
      "A",
      undefined,
      "env add requires a value (use an empty string to set an empty value)",
    ],
    ["env-remove", "A", "", "env remove takes only a name"],
    ["env-add", "A", "", undefined],
    ["env-remove", "A", undefined, undefined],
    ["env-add", "A", "a\0b", "setenv: invalid argument"],
  ])("%s %j %j", (operation, name, value, message) => {
    const result = validateEnvChange(operation, { name, value });
    if (message === undefined) expect(Result.isSuccess(result)).toBe(true);
    else expect(result).toEqual(Result.fail(message));
  });

  test.each([
    ["env-add", "sample"],
    ["env-remove", undefined],
  ] as const)("%s result has the protocol shape", (operation, value) => {
    const valid = validateEnvChange(operation, { name: "BOTLAKE_PARITY_VALUE", value });
    if (Result.isFailure(valid)) throw new Error(valid.failure);
    expectProtocol(
      text(frame({ ok: true, result: envChangeResult(valid.success) })),
      wireReply(operation),
    );
  });
});

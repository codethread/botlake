import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { WorkspaceCustodies } from "../src/ports/workspace-custodies.ts";
import { TestFailure } from "./fakes/failure.ts";
import { bytes, reply } from "./lake/support.ts";
import { botlakeError, clean, makeHarness, messages, run } from "./supervisor-harness.ts";

test("request, handle and workspace faults leave a sibling routable and inspect available mid-drain", () =>
  run((logs) =>
    Effect.gen(function* () {
      const h = yield* makeHarness(
        Layer.succeed(WorkspaceCustodies, {
          open: () => Effect.void,
          shutdown: Effect.void,
          logLive: Effect.void,
          request: (workspace, op) => {
            if (workspace === "/w/alpha" && op === "process.cancel")
              return Effect.fail(new TestFailure("handle stop uncertain"));
            if (workspace === "/w/alpha" && op === "process.launch")
              return Effect.fail(new TestFailure("ledger faulted"));
            return Effect.succeed(bytes('{"ok":true}'));
          },
          snapshot: Effect.succeed({
            activeProcesses: { "/w/beta": [{ handle: "h", owner: "tester", key: "test" }] },
            custodyFaults: { "/w/alpha": "private diagnostic text" },
          }),
        }),
      );
      const runner = yield* h.start("/w/alpha", { S: "sensitive env contents" });
      yield* h.start("/w/beta");
      expect((yield* h.call({ protocol_version: 0 }).finished)[0]).toMatchObject({ ok: false });
      expect(messages(logs)).toContain("malformed supervisor request");
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: "lake transition",
          member: "/w/beta",
          to: "ready",
          request_id: "r2",
        }),
      );
      const stopped = h.call({ operation: "lake-stop", workspace: "alpha", payload: {} });
      expect(yield* runner.control).toMatchObject({ kind: "drain" });
      const processCall = (operation: string, workspace = "/w/alpha") =>
        h.call({ workspace, operation, payload: {} }).finished;
      expect(yield* processCall("process.cancel")).toEqual([botlakeError("handle stop uncertain")]);
      expect(yield* processCall("process.launch")).toEqual([botlakeError("ledger faulted")]);
      expect((yield* processCall("process.launch", "/w/beta"))[0]).toMatchObject({ ok: true });
      expect(
        (yield* h.call({ operation: "lake-resolve", workspace: "beta" }).finished)[0],
      ).toMatchObject({ ok: true, result: { path: "/w/beta" } });
      const inspected = yield* h.call({ operation: "inspect" }).finished;
      expect(inspected[0]).toMatchObject({
        ok: true,
        result: {
          runtime: "bun",
          addonPath: "/test/botlake-native.node",
          custody: { activeProcesses: 1, faultSample: ["/w/alpha"] },
          members: [
            { path: "/w/alpha", state: "draining" },
            { path: "/w/beta", state: "ready" },
          ],
        },
      });
      expect(JSON.stringify(inspected)).not.toContain("sensitive env contents");
      expect(JSON.stringify(inspected)).not.toContain("private diagnostic text");
      expect(stopped.done).toBe(false);
      yield* runner.reply(reply({ kind: "stopped", generation: runner.generation }));
      yield* runner.exit(clean);
      expect((yield* stopped.finished)[0]).toMatchObject({ ok: true });
    }),
  ));

test("ambiguous or malformed request envelopes each receive one error frame", () =>
  run(() =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const base = '{"protocol_version":1,"request_id":"r","operation":"status"';
      for (const request of [
        bytes(`${base},"oper\\u0061tion":"stop"}\n`),
        bytes(`${base},"__proto__":null}\n`),
        bytes(`${base},"extra":1}\n`),
        Buffer.concat([bytes(`${base},"workspace":"`), Uint8Array.of(0xff), bytes('"}\n')]),
        bytes(`${base}} {}\n`),
      ]) {
        const frames = yield* h.callRaw(request).finished;
        const message: unknown = expect.any(String);
        expect(frames).toEqual([
          {
            ok: false,
            error: { type: "error", code: "botlake", message },
          },
        ]);
      }
    }),
  ));

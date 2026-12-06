import { expect, test } from "bun:test";

import * as Effect from "effect/Effect";

import { makeFakeLakeHost } from "../src/adapters/fake-lake-host.ts";

test("a scripted runner can close replies independently of control and exit", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { host, nextRunner } = yield* makeFakeLakeHost;
        const member = yield* host.start("/member", { LANG: "C" });
        const runner = yield* nextRunner;
        expect(runner.env).toEqual({ LANG: "C" });
        expect(runner.generation).toBe(member.generation);
        yield* member.activate;
        expect(yield* runner.control).toEqual({ kind: "activate" });
        yield* runner.endReplies;
        expect(yield* member.nextReply).toBeNull();
        yield* member.drain("restart", 12);
        expect(yield* runner.control).toEqual({ kind: "drain", reason: "restart", finishMs: 12 });
        yield* member.kill;
        expect((yield* member.exited).signal).toBe("SIGKILL");
      }),
    ),
  );
});

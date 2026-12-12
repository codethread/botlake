import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { drainFinishMs } from "../../cli/botlake/src/domain/lake/member.ts";
import { executables } from "./fixtures/executables.ts";
import {
  compatBinEnv,
  requestLine,
  system,
  systemWithReleasedSupervisor,
} from "./fixtures/system.ts";
import { connectWire } from "./fixtures/wire-client.ts";

const oldSupervisor = process.env["BOTLAKE_TEST_RELEASED_SUPERVISOR"];
if (process.env[compatBinEnv] !== undefined) {
  test("mixed wire-v1 peers stop an open stream with one uncertain terminal", async () => {
    const host =
      oldSupervisor === undefined
        ? await system()
        : await systemWithReleasedSupervisor(executables(oldSupervisor));
    try {
      const workspace = await host.workspace("drain-peer", ["./held.ts"]);
      const reason = Bun.file(join(workspace, "reason"));
      await Bun.write(
        join(workspace, "held.ts"),
        oldSupervisor === undefined
          ? `import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { defineOp } from "@botlake/core";
import { z } from "zod";
export default { name: "held", activate(ctx) {
  ctx.register(defineOp({ name: "held", input: z.null(), output: z.string(), stream: true,
    async *handler(_input, _ctx, call) {
      call.signal.addEventListener("abort", () => {
        writeFileSync(${JSON.stringify(reason.name)}, call.signal.reason.code);
      }, { once: true });
      yield "held";
      await delay(60_000, undefined, { signal: call.signal });
    }
  }));
}};`
          : `import { writeFileSync } from "node:fs";
import { defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
export default defineExtension({ name: "held", activate(lake) {
  lake.op({ name: "held", description: "Hold an open stream", input: Schema.Null,
    output: Schema.String, cli: false, stream: true, handler(_input, call) {
      return Effect.succeed(Stream.concat(Stream.succeed("held"), Stream.never).pipe(
        Stream.ensuring(Effect.sync(() => writeFileSync(${JSON.stringify(reason.name)}, call.reason)))
      ));
    }
  });
}})();`,
      );
      await host.botlake(["lake", "start", "--workspace", workspace]);
      const call = connectWire(
        join(host.home, "botlake.sock"),
        requestLine({
          protocol_version: 1,
          request_id: "open",
          operation: "invoke",
          workspace: "drain-peer",
          payload: { name: "held", input: null },
        }),
      );
      try {
        const prefix = framesOf(await call.twoLines);
        expect(prefix).toEqual([{ protocol_version: 1, request_id: "open", stream: true }, "held"]);
        const began = performance.now();
        const stopping = host.botlake(["lake", "stop", "--workspace", workspace]);
        const [ended] = await Promise.all([
          call.finished.then((text) => ({ text, ms: performance.now() - began })),
          stopping,
        ]);
        // Product budget: released peers close the upstream before the runner's drain bound.
        expect(ended.ms).toBeLessThan(drainFinishMs);
        expect(framesOf(ended.text)).toEqual([
          ...prefix,
          {
            protocol_version: 1,
            request_id: "open",
            done: true,
            success: false,
            error: {
              type: "error",
              code: "lake-stopping",
              message: "Lake is stopping",
              details: { workspace: await realpath(workspace), delivery: "uncertain" },
            },
          },
        ]);
        expect(await reason.text()).toBe(oldSupervisor === undefined ? "cancelled" : "disconnect");
      } finally {
        call.socket.destroy();
      }
    } finally {
      await host.close();
    }
  }, 60_000);
}

function framesOf(text: string) {
  return text
    .trim()
    .split("\n")
    .map((line) => z.json().parse(JSON.parse(line)));
}

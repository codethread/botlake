import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defineExtension,
  defineOp,
  Fault,
  isStream,
  Runtime,
  type Extension,
  type PromiseProjection,
} from "@botlake/core";
import { defineExtension as definePromiseExtension } from "@botlake/core/promise";
import { z } from "zod";

import {
  consumers,
  provider,
  refusal,
  releasedProbe,
} from "../../packages/core/test/fixtures/service-projection.ts";
import { rejected } from "./assert.ts";
import { source, system } from "./fixtures/system.ts";

const input = z.strictObject({});

test("selected services share one scoped activation, callbacks, streams and transactions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bl-projection-"));
  const runtime = new Runtime({ database: join(dir, "one.db"), workspace: dir });
  const sibling = new Runtime({ database: join(dir, "two.db"), workspace: dir });
  const records: string[] = [];
  const selected = provider("first", (step) => {
    records.push(step);
  });
  const other = provider("second");
  const unopened = provider("unselected");
  const waits = [heldCallback(), heldCallback()];
  const fenced = Promise.withResolvers<unknown>();
  let next = 0;
  let saved: PromiseProjection | undefined;
  try {
    expect(records).toEqual([]);
    expect(() => selected.instance(runtime.context)).toThrow("not activated in this context");
    await runtime.start([
      ...consumers(selected, {
        wait(signal) {
          const pending = waits[next++];
          if (pending === undefined) throw new Error("Unexpected callback");
          pending.entered.resolve(signal);
          return pending.result.promise;
        },
        refused(reason) {
          fenced.resolve(reason);
        },
        capture(call) {
          saved = call;
        },
      }),
      releasedProbe(() => saved),
      selected,
    ]);
    await sibling.start([...consumers(other), other]);
    expect(records).toEqual(["activated:first"]);
    expect(() => selected.instance(sibling.context)).toThrow("not activated in this context");
    expect(() => unopened.instance(runtime.context)).toThrow("not activated in this context");
    expect(await runtime.invoke("native-read", { text: "value" })).toBe("first:value");
    expect(await sibling.invoke("native-read", { text: "value" })).toBe("second:value");
    expect(await runtime.invoke("forward", {})).toBe("first:start:first:first:true");
    expect(await sibling.invoke("reverse", {})).toBe("second:old");
    expect(await runtime.invoke("optional", {})).toBe(false);
    expect(
      await runtime.invoke(
        "legacy-forward",
        { text: "value" },
        {
          env: { BL_PROJECTION_TEST: "legacy env held" },
        },
      ),
    ).toMatchObject({ title: "first:value", from: "legacy env held" });

    const reversed = iterator(await runtime.invoke("reverse-stream", {}));
    expect(await reversed.next()).toEqual({ done: false, value: "old first" });
    expect(await reversed.next()).toEqual({ done: false, value: "old second" });
    expect((await reversed.next()).done).toBe(true);
    const streamed = iterator(await runtime.invoke("forward-stream", {}));
    expect(await streamed.next()).toEqual({ done: false, value: "first" });
    expect(records).toEqual(["activated:first", "opened:first"]);
    await streamed.return?.();
    // The request terminal can precede cleanup. Stopping below joins the owner.

    for (const op of ["forward-refuse", "reverse-refuse"])
      expect(await rejected(runtime.invoke(op, {}))).toMatchObject(refusal);
    const before = runtime.graph.count();
    expect(await rejected(runtime.invoke("projection-admit", { text: "rollback" }))).toMatchObject(
      refusal,
    );
    expect(runtime.graph.count()).toBe(before);
    expect(await runtime.invoke("projection-admit", { text: "committed" })).toBeString();
    expect(runtime.graph.count()).toBe(before + 1);
    expect(sibling.graph.count()).toBe(1);

    for (const [index, op] of ["reverse", "forward-wait"].entries()) {
      const held = waits[index];
      if (held === undefined) throw new Error(`No callback for ${op}`);
      const abort = new AbortController();
      const cancelled = rejected(runtime.invoke(op, {}, { signal: abort.signal }));
      const foreign = await held.entered.promise;
      const reason = new Fault("test-cancel", `disconnected ${op}`);
      const observed = Promise.withResolvers<unknown>();
      foreign.addEventListener(
        "abort",
        () => {
          observed.resolve(foreign.reason);
        },
        { once: true },
      );
      abort.abort(reason);
      expect(await cancelled).toBe(reason);
      expect(await observed.promise).toBe(reason);
      held.result.resolve(`late ${op}`);
      if (op === "forward-wait") expect(await fenced.promise).toBe(reason);
    }
    expect(await rejected(runtime.invoke("released", {}))).toMatchObject({ code: "lifecycle" });
    await runtime.stop();
    expect(records).toEqual(["activated:first", "opened:first", "closed:first", "finalized:first"]);
    expect(() => selected.instance(runtime.context)).toThrow("not activated in this context");
    const reopened = new Runtime({ database: join(dir, "one.db"), workspace: dir });
    try {
      await reopened.start([]);
      expect(
        reopened.graph
          .all()
          .map(({ title }) => title)
          .toSorted(),
      ).toEqual(["committed", "first:value"]);
    } finally {
      await reopened.stop();
    }
  } finally {
    for (const pending of waits) pending.result.resolve("cleanup");
    await Promise.all([runtime.stop(), sibling.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested Promise calls cannot use an ambient service from the outer lake", async () => {
  const first = new Runtime({ database: ":memory:" });
  const second = new Runtime({ database: ":memory:" });
  const outer = provider("outer");
  const inner = definePromiseExtension({
    name: "nested-projection",
    activate(lake) {
      lake.op({
        name: "leak",
        description: "Use the outer face in a different caller",
        input,
        handler: () => outer.instance(first.context).lookup("must not load"),
      });
    },
  });
  const caller: Extension = {
    name: "nested-caller",
    activate(ctx) {
      ctx.register(
        defineOp({
          name: "nested",
          input,
          output: z.string(),
          handler: async () => {
            await second.invoke("leak", {});
            return "unexpected success";
          },
        }),
      );
    },
  };
  try {
    await first.start([outer, caller]);
    await second.start([inner()]);
    expect(await rejected(first.invoke("nested", {}))).toMatchObject({
      code: "lifecycle",
      message: "Service projection requires its active caller in this lake",
    });
  } finally {
    await Promise.all([first.stop(), second.stop()]);
  }
});

test("bad requires values do not fall back to names", async () => {
  const definition = defineExtension({
    name: "required",
    activate() {
      throw new Error("activation must not run");
    },
  });
  const selected = definition();
  const invalid = [selected, "required", { name: "required" }, () => selected, null];
  for (const value of invalid) {
    const consumer = defineExtension({
      name: "bad-requires",
      // @ts-expect-error -- A selected value or arbitrary name is not a definition.
      requires: { required: value },
      activate() {
        throw new Error("activation must not run");
      },
    });
    const runtime = new Runtime({ database: ":memory:" });
    try {
      expect(await rejected(runtime.start([selected, consumer()]))).toMatchObject({
        code: "dependency",
        message:
          value === selected
            ? "bad-requires requires the required definition, not the selected binding"
            : "bad-requires requires a definition or R1 extension for 'required'",
      });
    } finally {
      await runtime.stop();
    }
  }
});

test("lake.ts spread wrappers can delegate selected activation exactly once", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("wrapped-projection", []);
    await Bun.write(
      join(workspace, "fixture.ts"),
      Bun.file(join(source, "packages/core/test/fixtures/service-projection.ts")),
    );
    const config = join(workspace, ".botlake/lake.ts");
    const write = (twice: boolean) =>
      Bun.write(
        config,
        `
import { createLake } from "@botlake/core";
import { provider, consumers } from "../fixture.ts";
const binding = provider("wrapped");
export const lake = createLake({ name: "wrapped-projection", extensions: [
  ...consumers(binding), { ...binding, async activate(ctx) {
    await binding.activate(ctx);
    ${twice ? "await binding.activate(ctx);" : ""}
  } },
] });`,
      );
    await write(false);
    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.bl(workspace, "native-read", { text: "loaded" })).toBe("wrapped:loaded");
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    await write(true);
    expect(await host.botlake(["lake", "start", "--workspace", workspace], false)).toContain(
      "projection-provider already activated in this lake",
    );
  } finally {
    await host.close();
  }
}, 60_000);

function iterator(result: unknown): AsyncIterator<unknown> {
  if (!isStream(result)) throw new Error("Expected a stream");
  return result[Symbol.asyncIterator]();
}

function heldCallback() {
  return {
    entered: Promise.withResolvers<AbortSignal>(),
    result: Promise.withResolvers<string>(),
  };
}

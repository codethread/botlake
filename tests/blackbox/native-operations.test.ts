import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { isFault, priming, Runtime, type Extension } from "@botlake/core";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { install, requestLine, source, system } from "./fixtures/system.ts";

const reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.json(), content_type: z.string().optional() }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string(), details: z.json() }),
  }),
]);

// These extensions are loaded as JS in the installed lake, not typechecked fixtures.
const foreign = `
import { defineExtension, defineOp } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
export const forged = defineExtension({name:"forged", activate(lake) {
  lake.op({ name:"forged", description:"Forge a non-JSON result", cli:false,
    input: Schema.String,
    handler: (kind) => Effect.sync(() => {
      switch (kind) {
        case "hidden-work": return Object.defineProperty({ ok:true }, "lost", { value:Effect.void });
        case "hidden-data": return Object.defineProperty({ ok:true }, "lost", { value:123 });
        case "symbol-key": return { ok:true, [Symbol("lost")]:123 };
        case "array-key": return Object.assign([1], { lost:123 });
        case "proto-key": return { ["__proto__"]:123 };
        default: return { nested: [kind === "effect" ? Effect.succeed(1) : Promise.resolve(1)] };
      }
    }) });
  lake.op({ name:"forged-before-codec", description:"A codec must not discard hidden work", cli:false,
    input: Schema.String, output: Schema.Struct({ ok:Schema.Boolean }),
    handler: () => Effect.sync(() => Object.defineProperty({ ok:true }, "lost", { value:Effect.void })) });
}})();
export const legacy = { name:"legacy", activate(ctx) {
  ctx.register({ name:"raw", dependencies:[], stream:false, deadline:"standard",
    async invoke(input, ctx, req) { return [input, ctx.env.bl.EXAMPLE_CALL_ENV ?? null, req.identity]; } });
  const standard = { "~standard": { version:1, vendor:"fixture", async validate(value) {
    return typeof value === "string" ? { value: value.toUpperCase() } : { issues:[{ message:"expected text" }] };
  } } };
  ctx.register(defineOp({ name:"standard", input:standard, output:standard,
    cli:{ description:"Async Standard Schema without metadata" }, handler: (value) => value + "!" }));
}};
export const nonObject = defineExtension({ name:"non-object", activate(lake) {
  lake.op({ name:"non-object", description:"Missing cli:false", input:Schema.String, handler:Effect.succeed });
}})();
export const nonJsonObject = defineExtension({ name:"non-json-object", activate(lake) {
  lake.op({ name:"non-json-object", description:"Input has no JSON Schema", input:Schema.Struct({ [Symbol("key")]:Schema.String }), handler:() => Effect.void });
}})();
`;

const extensionModule = z.object({
  default: z.custom<Extension>(
    (value) => typeof value === "object" && value !== null && "activate" in value,
  ),
});

// The public import running in a packed lake and the test's already-loaded Core are separate copies.
test("native unary operations share argv, discovery, wire and embedded invocation with R1 ops", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("unary", []);
    await install(workspace, { ...host.packages, effect: "4.2.0" });
    await Bun.write(
      join(workspace, "native.ts"),
      Bun.file(join(source, "packages/core/test/native-operations.ts")),
    );
    await Bun.write(join(workspace, "foreign.js"), foreign);
    await Bun.write(
      join(workspace, ".botlake/lake.ts"),
      `
import { createLake, priming } from "@botlake/core";
import native from "../native.ts";
import { forged, legacy } from "../foreign.js";
export const lake = createLake({ name: "unary", extensions: [native, forged, legacy, priming({ measure: "Add a local label." })] });
`,
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);

    const wire = async (name: string, input: unknown) =>
      reply.parse(
        JSON.parse(
          await host.wire(
            requestLine({
              protocol_version: 1,
              request_id: name,
              operation: "invoke",
              workspace: "unary",
              payload: {
                name,
                input,
                identity: "  wire-user ",
                env: { EXAMPLE_CALL_ENV: "wire-env" },
              },
            }),
          ),
        ),
      );
    expect(
      await host.cli([
        "--workspace",
        "unary",
        "measure",
        "count",
        "2",
        "--label",
        "a",
        "--label",
        "b",
      ]),
    ).toBe("4");
    expect(await host.cli(["--workspace", "unary", "argv-arrays", "[]", "--empty", "[]"])).toEqual({
      labels: [],
      empty: [],
    });
    expect(await host.cli(["--workspace", "unary", "encoded-keys", " 2000-01-01T00:00:00Z "])).toBe(
      "2000-01-01T00:00:00.000Z",
    );
    expect(await host.bl("unary", "help", [])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "measure", stream: false }),
        expect.objectContaining({ name: "caller", stream: false }),
      ]),
    );
    expect(await host.bl("unary", "help", ["measure", "count"])).toMatchObject([
      {
        cli: {
          positionals: [
            { name: "count", type: "string", description: "Item count", required: true },
          ],
          flags: { label: { key: "extraLabels", type: "string", multiple: true } },
        },
      },
    ]);
    expect(await host.bl("unary", "about", ["measure"])).toMatchObject([
      { about: "Inputs are decoded before measurement." },
    ]);
    expect(await host.bl("unary", "prime", ["measure"])).toMatchObject([
      { primer: "Pass the encoded count.\n\nAdd a local label." },
    ]);
    expect(await host.bl("unary", "schema", ["measure"])).toMatchObject([
      {
        jsonSchema: {
          input: {
            anyOf: [
              {
                properties: {
                  command: { const: "count" },
                  count: { type: "string" },
                  extraLabels: { $ref: "#/$defs/label~1list" },
                },
                $defs: { "label/list": { type: "array", items: { type: "string" } } },
              },
              { properties: { command: { const: "defect" } } },
            ],
          },
          output: { anyOf: [{ type: "string" }, {}] },
        },
      },
    ]);
    expect(await wire("caller", { message: " Hello " })).toEqual({
      ok: true,
      result: "Hello: wire-user/wire-env",
      content_type: "text/plain",
    });
    const text = Bun.spawn([host.blBin, "--workspace", "unary", "caller", " Hello "], {
      env: { ...host.env, EXAMPLE_CALL_ENV: "cli-env" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, output, error] = await Promise.all([
      text.exited,
      new Response(text.stdout).text(),
      new Response(text.stderr).text(),
    ]);
    expect({ exit, output, error }).toEqual({
      exit: 0,
      output: "Hello: fixture/cli-env\n",
      error: "",
    });
    expect(await wire("private-count", "8")).toMatchObject({ ok: true, result: 9 });
    expect(await host.cli(["--workspace", "unary", "private-count"], false)).toContain(
      "accepts JSON input only",
    );
    expect(await host.bl("unary", "help", ["private-count"], false)).toContain(
      "Unknown op: private-count",
    );

    for (const [input, message] of [
      [{ command: "count", count: 1 }, "input schema validation failed"],
      [{ command: "count", count: "0" }, "output schema validation failed"],
      [{ command: "constructor" }, "Unknown command: constructor"],
    ] as const) {
      expect(await wire("measure", input)).toMatchObject({
        ok: false,
        error: { code: "validation", message },
      });
    }
    expect(await wire("measure", { command: "count", count: "-1" })).toMatchObject({
      ok: false,
      error: { code: "measure/refused", details: { count: -1 } },
    });
    expect(await wire("measure", { command: "defect" })).toMatchObject({
      ok: false,
      error: { code: "runtime", message: "This throw is a defect" },
    });
    for (const kind of ["effect", "promise", "hidden-work"])
      expect(await wire("forged", kind)).toMatchObject({
        ok: false,
        error: { code: "validation", message: "output contains an Effect, Promise or stream" },
      });
    expect(await wire("forged-before-codec", "input")).toMatchObject({
      ok: false,
      error: { code: "validation", message: "output contains an Effect, Promise or stream" },
    });
    for (const kind of ["hidden-data", "symbol-key", "array-key", "proto-key"])
      expect(await wire("forged", kind)).toMatchObject({
        ok: false,
        error: { code: "validation", message: "output must contain only JSON data properties" },
      });
    expect(await wire("bins", { command: "list", extra: 42 })).toMatchObject({
      ok: false,
      error: { code: "validation", message: "input schema validation failed" },
    });
    expect(await wire("raw", 17)).toMatchObject({
      ok: true,
      result: [17, "wire-env", "wire-user"],
    });
    expect(await wire("standard", "echo")).toMatchObject({ ok: true, result: "ECHO!" });
    expect(await host.bl("unary", "schema", ["standard"])).toMatchObject([{ jsonSchema: null }]);

    const { default: installed } = extensionModule.parse(
      await import(pathToFileURL(join(workspace, "native.ts")).href),
    );
    const runtime = new Runtime({ database: join(host.dir, "embedded.db") });
    try {
      await runtime.start([
        installed,
        priming({ measure: (_ctx, call) => `Hello ${call.identity}` }),
      ]);
      expect(await runtime.invoke("measure", { command: "count", count: "3" })).toBe("3");
      const fault = await rejected(runtime.invoke("measure", { command: "count", count: "-1" }));
      expect(isFault(fault)).toBe(true);
      expect(fault).toMatchObject({ code: "measure/refused", details: { count: -1 } });
      expect(runtime.discovery("measure", "prime", [], { identity: "embedded" })).toMatchObject([
        { primer: "Pass the encoded count.\n\nHello embedded" },
      ]);
    } finally {
      await runtime.stop();
    }

    const imported = z
      .object({
        nonObject: extensionModule.shape.default,
        nonJsonObject: extensionModule.shape.default,
      })
      .parse(await import(pathToFileURL(join(workspace, "foreign.js")).href));
    for (const extension of [imported.nonObject, imported.nonJsonObject]) {
      const invalid = new Runtime({ database: join(host.dir, "invalid.db") });
      try {
        const startupError = await rejected(invalid.start([extension]));
        expect(startupError).toMatchObject({ code: "cli" });
        expect(startupError.message).toContain(`${extension.name}: cannot derive CLI from input`);
        expect(startupError.message).toContain("cli: false");
      } finally {
        await invalid.stop();
      }
    }
  } finally {
    await host.close();
  }
}, 30_000);

test("embedded bin plans do not expose the executable registry's mutable data", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  try {
    await runtime.start([
      {
        name: "bins-fixture",
        activate(ctx) {
          ctx.bin("example", {
            description: "Example executable",
            exec: { command: "echo", env: { EXAMPLE_BIN: "registered" } },
          });
        },
      },
    ]);
    const request = { command: "plan", name: "example" };
    const plan = await runtime.invoke("bins", request);
    if (
      typeof plan !== "object" ||
      plan === null ||
      !("exec" in plan) ||
      typeof plan.exec !== "object" ||
      plan.exec === null ||
      !("env" in plan.exec) ||
      typeof plan.exec.env !== "object" ||
      plan.exec.env === null
    )
      throw new Error("Expected bin plan environment");
    expect(Reflect.set(plan.exec.env, "EXAMPLE_BIN", "changed")).toBe(true);
    expect(await runtime.invoke("bins", request)).toMatchObject({
      exec: { env: { EXAMPLE_BIN: "registered" } },
    });
  } finally {
    await runtime.stop();
  }
});

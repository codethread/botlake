import { expect, test } from "bun:test";
import { cp, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  createLake,
  defineExtension,
  defineOp,
  loadWorkspace,
  optional,
  Runtime,
  type Definition,
  type Extension,
  type LakeDefinition,
  type Resource,
  type WorkspaceInfo,
} from "@botlake/core";
import { z } from "zod";

import { rejected } from "./assert.ts";
import { source, system } from "./fixtures/system.ts";

type Probe = Definition<
  [
    {
      park: "activation" | "start" | null;
      releaseOnRevoke?: boolean;
      record: (step: string) => void;
    },
  ]
>;

const registrationAndStart = [
  "provider:activate",
  "native:activate:configured",
  "consumer:activate",
  "provider:start",
  "native:start",
  "consumer:start",
];
const revokeAndStop = [
  "consumer:revoke",
  "native:revoke",
  "provider:revoke",
  "consumer:stop",
  "native:stop",
  "provider:stop",
];

// The in-process and supervisor paths use the same real extension modules, including an unchanged identity package.
test("mixed installed lakes preserve bindings, prerequisite order and package metadata", async () => {
  const host = await system();
  try {
    const specifiers = [
      "./selection/consumer.ts",
      "./selection/native.ts",
      "./selection/legacy.ts",
      "@botlake/extension-identity",
    ];
    const workspace = await realpath(await host.workspace("activation", specifiers));
    const fixture = join(workspace, "selection");
    await cp(join(source, "packages/core/test/fixtures/activation"), fixture, { recursive: true });
    const manifest = z
      .record(z.string(), z.unknown())
      .parse(await Bun.file(join(workspace, ".botlake/package.json")).json());
    await Bun.write(
      join(workspace, ".botlake/package.json"),
      JSON.stringify({
        ...manifest,
        botlake: {
          name: "activation",
          extensions: specifiers,
        },
      }),
    );
    await Bun.write(
      join(fixture, "package.json"),
      JSON.stringify({ name: "selection", version: "1.2.3", description: "Selected fixture" }),
    );
    await Bun.write(join(fixture, "README.md"), "Selected fixture\n");

    const { extensions, info } = await loadWorkspace(workspace);
    expect(info.extensions[1]).toEqual({
      name: "native-registrar",
      description: "Selected fixture",
      specifier: "./selection/native.ts",
      module: join(fixture, "native.ts"),
      source: join(fixture, "native.ts"),
      readme: join(fixture, "README.md"),
      packageJson: join(fixture, "package.json"),
      version: "1.2.3",
    });
    const selected = z
      .object({
        default: z.unknown(),
        interruptible: z.custom<Probe>((value) => typeof value === "function"),
      })
      .parse(await import(pathToFileURL(join(fixture, "native.ts")).href));
    expect(selected.default).toBe(extensions[1]);
    const enriched: WorkspaceInfo = structuredClone(info);
    for (const entry of enriched.extensions) entry.description = "enriched";
    expect(enriched.extensions[1]?.description).toBe("enriched");
    expect(await Bun.file(join(workspace, "activations.log")).exists()).toBe(false);

    const first = new Runtime({ database: ":memory:", workspace });
    const fails = join(workspace, "fails");
    await mkdir(fails);
    const second = new Runtime({ database: ":memory:", workspace: fails });
    try {
      await first.start(extensions);
      expect(await rejected(second.start(extensions))).toMatchObject({
        code: "fixture",
        message: "fixture start failed",
      });
      await second.stop();
      expect(await trace(fails)).toEqual([
        ...registrationAndStart,
        ...revokeAndStop.map((step) => (step === "native:stop" ? "native:failed" : step)),
      ]);
      expect(await trace(workspace)).toEqual(registrationAndStart);
      await Promise.all([first.stop(), first.stop()]);
      expect(await trace(workspace)).toEqual([...registrationAndStart, ...revokeAndStop]);
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }

    await host.botlake(["lake", "start", "--workspace", workspace]);
    expect(await host.botlake(["lake", "info", "--workspace", workspace])).toMatchObject({
      coreVersion: info.coreVersion,
      lakeWireVersion: 1,
      extensions: [
        { name: "legacy-consumer" },
        { ...info.extensions[1], specifier: null, module: null },
        { name: "legacy-provider" },
        { name: "identity" },
      ],
    });
    expect(await host.bl("activation", "identity", { command: "list" })).toEqual({
      identities: [],
      total: 0,
      nextOffset: null,
    });
    await host.botlake(["lake", "stop", "--workspace", workspace]);
    expect(await trace(workspace)).toEqual([
      ...registrationAndStart,
      ...revokeAndStop,
      ...registrationAndStart,
      ...revokeAndStop,
    ]);
    await checkInterruptedStartup(selected.interruptible);
    await checkRegistrationFailure(selected.interruptible);
  } finally {
    await host.close();
  }
}, 60_000);

test("invalid mixed selections are refused before any extension activates", async () => {
  const activations: string[] = [];
  const a: Extension = {
    name: "a",
    requires: ["b"],
    activate() {
      activations.push("a");
    },
  };
  const b = defineExtension({
    name: "b",
    source: "file:///first-copy/b.ts",
    requires: { a },
    activate() {
      activations.push("b");
    },
  });
  const impostor = defineExtension({
    name: "b",
    source: "file:///second-copy/b.ts",
    activate() {
      activations.push("impostor");
    },
  });
  const c = defineExtension({
    name: "c",
    requires: { b: optional(b) },
    activate() {
      activations.push("c");
    },
  });
  const cases: [LakeDefinition, Record<string, string>][] = [
    [
      createLake({ extensions: [b(), b()] }),
      { code: "collision", message: "Duplicate extension: b" },
    ],
    [
      createLake({ extensions: [b()] }),
      { code: "dependency", message: "b requires explicitly selected a" },
    ],
    [
      createLake({ extensions: [a, b()] }),
      { code: "dependency", message: "Extension dependency cycle: a -> b -> a" },
    ],
    [
      createLake({ extensions: [c(), impostor()] }),
      {
        code: "dependency",
        message:
          "c requires the exact b binding from file:///first-copy/b.ts; selected binding is from file:///second-copy/b.ts",
      },
    ],
  ];
  for (const [selection, error] of cases) {
    const runtime = new Runtime({ database: ":memory:" });
    try {
      expect(await rejected(runtime.start([...selection.extensions]))).toMatchObject(error);
    } finally {
      await runtime.stop();
    }
  }
  expect(activations).toEqual([]);
  const runtime = new Runtime({ database: ":memory:" });
  try {
    expect(() => c().activate(runtime.context)).toThrow(
      "Select the native binding directly in createLake or Runtime.start. Wrapping native activate(ctx) in lake.ts is not supported until task 957.",
    );
    await runtime.start([c()]);
  } finally {
    await runtime.stop();
  }
  expect(activations).toEqual(["c"]);
});

test("legacy resources may install quiesce in start; stop after closure is a no-op", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  const order: string[] = [];
  const resource: Resource = {
    start() {
      resource.quiesce = () => {
        order.push("quiesce");
        throw new Error("revoke failed");
      };
    },
    stop() {
      order.push("stop");
    },
  };
  try {
    await runtime.start([
      {
        name: "resource",
        activate(ctx) {
          ctx.resource(resource);
        },
      },
    ]);
    const stopped = runtime.stop();
    expect(order).toEqual(["quiesce"]);
    expect(runtime.stop()).toBe(stopped);
    expect((await rejected(stopped)).message).toBe("Resource shutdown failed");
    await runtime.stop();
    expect(order).toEqual(["quiesce", "stop"]);
  } finally {
    await runtime.stop();
  }
});

for (const phase of ["activation", "start"] as const) {
  test(`reentrant stop joins an independently settling legacy ${phase}`, async () => {
    const runtime = new Runtime({ database: ":memory:" });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<{ closing: Promise<void> }>();
    const order: string[] = [];
    const resource: Resource = {
      start: hold,
      quiesce() {
        order.push("quiesce");
      },
      stop() {
        order.push("dispose");
      },
    };
    const failed = rejected(
      runtime.start([
        {
          name: "reentrant-legacy",
          activate(ctx): void | Promise<void> {
            if (phase === "activation") return hold();
            ctx.resource(resource);
          },
        },
      ]),
    );
    try {
      // The callback returns a Promise other than stop's Promise, so it can settle independently.
      const { closing } = await entered.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(order).toEqual(phase === "start" ? ["quiesce"] : []);
      expect(runtime.graph.count()).toBe(0);
      release.resolve();
      await closing;
      expect(await failed).toBeInstanceOf(Error);
      expect(order).toEqual(phase === "start" ? ["quiesce", "settled", "dispose"] : ["settled"]);
    } finally {
      release.resolve();
      await runtime.stop();
    }

    function hold(): Promise<void> {
      entered.resolve({ closing: runtime.stop() });
      return release.promise.then(() => {
        order.push("settled");
      });
    }
  });
}

async function checkInterruptedStartup(probe: Probe): Promise<void> {
  for (const releaseOnRevoke of [false, true]) {
    for (const park of ["activation", "start"] as const) {
      const runtime = new Runtime({ database: ":memory:" });
      const entered = Promise.withResolvers<void>();
      const order: string[] = [];
      const selection = probe({
        park,
        releaseOnRevoke,
        record(step) {
          order.push(step);
          if (step === "parked") entered.resolve();
        },
      });
      const start = runtime.start([selection]).then(
        () => "ready",
        () => "failed",
      );
      await entered.promise;
      const closing = runtime.stop();
      const revoked = releaseOnRevoke
        ? ["parked", "revoked", "remaining-revoke"]
        : ["parked", "revoked"];
      // In the synchronous-release case, the unfenced startup would already have run onStart.
      expect(order).toEqual(revoked);
      expect(await rejected(runtime.invoke("help", []))).toMatchObject({ code: "lifecycle" });
      await closing;
      expect(await start).toBe("failed");
      await runtime.stop();
      expect(order).toEqual([...revoked, "failed-exit"]);
    }
  }
}

async function checkRegistrationFailure(probe: Probe): Promise<void> {
  const runtime = new Runtime({ database: ":memory:" });
  const order: string[] = [];
  const scoped = probe({
    park: null,
    record(step) {
      order.push(step);
    },
  });
  const invalid: Extension = {
    name: "invalid-registration",
    requires: [scoped.name],
    activate(ctx) {
      ctx.register(
        defineOp({
          name: "bad-op",
          input: z.null(),
          output: z.null(),
          dependencies: ["unregistered-op"],
          handler: () => null,
        }),
      );
    },
  };
  try {
    expect(await rejected(runtime.start([invalid, scoped]))).toMatchObject({
      code: "dependency",
      message: "bad-op requires unregistered-op",
    });
  } finally {
    await runtime.stop();
  }
  expect(order).toEqual(["revoked", "failed-exit"]);
}

async function trace(workspace: string): Promise<string[]> {
  return (await Bun.file(join(workspace, "activations.log")).text()).trimEnd().split("\n");
}

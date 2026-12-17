import { expect, test } from "bun:test";
import { join } from "node:path";

import { Runtime } from "@botlake/core";
import identityExtension, { observeIdentity } from "@botlake/extension-identity";
import { leases } from "@botlake/extension-lease";
import { sessionIdentity } from "@botlake/native-session";
import { z } from "zod";

import { system } from "./fixtures/system.ts";

const claim = z.strictObject({
  lease: z.string(),
  slot: z.number().int(),
  token: z.uuid(),
  holder: z.string(),
  reason: z.string(),
  cwd: z.string(),
  claimedAt: z.iso.datetime(),
  existing: z.boolean(),
});
const identity = z.object({ identity: z.string() });

const preview = { description: "Preview devices", slots: 2 };
const scanner = { description: "Shared scanner", slots: 1 };

test("lease configuration rejects unusable names and resource definitions at selection", () => {
  for (const definitions of [
    { "": preview },
    { " preview": preview },
    { preview: { ...preview, slots: 0 } },
    { preview: { ...preview, slots: 1.5 } },
    { preview: { ...preview, description: " " } },
    { preview: { ...preview, typo: "extra key" } },
  ])
    expect(() => leases(definitions)).toThrow();
});

test("lease cleanup is visible when the Identity transaction returns and rolls back with it", async () => {
  const runtime = new Runtime({ database: ":memory:" });
  try {
    await runtime.start([identityExtension, leases({ scanner })]);
    const session = {
      provider: "pi" as const,
      nativeSessionId: "scanner-test",
      cwd: process.cwd(),
    };
    const { identity: holder } = observeIdentity(runtime.context, {
      ...session,
      event: "session-start",
    });
    const { token } = claim.parse(
      await runtime.invoke(
        "lease",
        { command: "claim", name: "scanner", reason: "scan" },
        { identity: holder },
      ),
    );
    const check = () => runtime.invoke("lease", { command: "check", name: "scanner", token });
    const close = () => observeIdentity(runtime.context, { ...session, event: "session-end" });

    expect(() =>
      runtime.graph.atomic(() => {
        close();
        throw new Error("outer transaction rolled back");
      }),
    ).toThrow("outer transaction rolled back");
    expect(await check()).toMatchObject({ held: true, ended: null });
    close();
    expect(await check()).toMatchObject({
      held: false,
      ended: { event: "session-end", actor: holder },
    });
  } finally {
    await runtime.stop();
  }
});

test("packed leases preserve capacity, ownership, fencing and native session cleanup through the CLI", async () => {
  const host = await system();
  try {
    const workspace = await host.workspace("leases", []);
    const configure = (select: boolean) =>
      Bun.write(
        join(workspace, ".botlake/lake.ts"),
        `import { createLake } from "@botlake/core";
import agents from "@botlake/extension-agents";
import identity from "@botlake/extension-identity";
import { leases } from "@botlake/extension-lease";
export const lake = createLake({ extensions: [identity, agents${select ? `, leases(${JSON.stringify({ preview, scanner })})` : ""}] });`,
      );
    await configure(true);
    const lake = (command: string) => host.botlake(["lake", command, "--workspace", workspace]);
    await lake("start");
    const cli = (...args: string[]) => host.cli(["--workspace", workspace, ...args]);
    const failure = async (...args: string[]) =>
      JSON.parse(
        z.string().parse(await host.cli(["--json", "--workspace", workspace, ...args], false)),
      ) as unknown;
    const as = (holder: string, ...args: string[]) => cli("--identity", holder, "lease", ...args);
    const take = async (holder: string, name = "preview") =>
      claim.parse(await as(holder, "claim", name, "verify layout, task 123-task-id"));
    const check = (token: string, name = "preview") =>
      cli("lease", "check", name, "--token", token);
    const observe = async (session: string, event: "session-start" | "session-end") =>
      identity.parse(
        await cli(
          "agent",
          "native",
          "--provider",
          "pi",
          "--native-session-id",
          session,
          "--cwd",
          workspace,
          "--event",
          event,
          "--audience",
          "human",
        ),
      ).identity;

    expect(await cli("help", "lease", "terminate")).toMatchObject([
      {
        cli: {
          positionals: [{ name: "name", type: "string" }],
          flags: { reason: { required: true }, slot: { type: "number" } },
        },
      },
    ]);
    const [{ primer }] = z
      .tuple([z.object({ primer: z.string() })])
      .parse(await cli("prime", "lease"));
    expect(primer).toContain("held: false means stop");
    const listed = await cli("lease", "list");
    expect(listed).toMatchObject({
      leases: [
        { ...preview, name: "preview", free: 2, holders: [] },
        { ...scanner, name: "scanner", free: 1, holders: [] },
      ],
    });
    expect(z.object({ usage: z.string() }).parse(listed).usage).toContain("bl lease claim NAME");
    expect(await failure("lease", "show", "missing")).toMatchObject({
      code: "unknown-lease",
      details: { declared: ["preview", "scanner"] },
    });
    const fixtureActor = host.env["BL_ACTOR"];
    host.env["BL_ACTOR"] = " ";
    expect(await failure("lease", "claim", "preview", "missing identity")).toMatchObject({
      code: "identity-required",
    });
    host.env["BL_ACTOR"] = fixtureActor;

    const alice = await take("alice");
    const bob = await take("bob");
    expect(alice).toMatchObject({ slot: 0, lease: "preview", holder: "alice", existing: false });
    expect(bob).toMatchObject({ slot: 1, lease: "preview", holder: "bob", existing: false });
    expect(await as("alice", "claim", "preview", "different reason")).toEqual({
      ...alice,
      existing: true,
    });
    expect(
      await failure("--identity", "carol", "lease", "claim", "preview", "the slots are full"),
    ).toMatchObject({
      code: "lease-held",
      details: { lease: "preview", holders: [{ token: alice.token }, { token: bob.token }] },
    });
    expect(await cli("lease", "show", "preview")).toMatchObject({
      free: 0,
      holders: [{ holder: "alice" }, { holder: "bob" }],
      history: [
        { event: "claim", token: bob.token },
        { event: "claim", token: alice.token },
      ],
    });
    expect(
      await as("carol", "release", "preview", "not the owner", "--token", alice.token),
    ).toMatchObject({ released: false, slot: null });
    expect(await check(alice.token)).toEqual({
      lease: "preview",
      held: true,
      slot: 0,
      holder: "alice",
      ended: null,
    });
    expect(await as("alice", "release", "preview", "done", "--token", alice.token)).toEqual({
      lease: "preview",
      released: true,
      slot: 0,
      note: null,
    });
    const next = await take("alice");
    expect(next.slot).toBe(0);
    expect(next.token).not.toBe(alice.token);
    expect(await as("alice", "release", "preview", "stale", "--token", alice.token)).toMatchObject({
      released: false,
      slot: null,
    });
    expect(
      await host.bl(workspace, "lease", { command: "check", name: "preview", token: alice.token }),
    ).toMatchObject({
      held: false,
      ended: { event: "release", reason: "done", actor: "alice" },
    });

    expect(await failure("lease", "terminate", "preview", "--reason", "need slot")).toMatchObject({
      code: "lease-target",
    });
    expect(
      await as(
        "coordinator",
        "terminate",
        "preview",
        "--slot",
        "0",
        "--reason",
        "need slot",
        "--token",
        alice.token,
      ),
    ).toMatchObject({ terminated: [] });
    expect(await check(next.token)).toMatchObject({ held: true });
    expect(
      await as(
        "coordinator",
        "terminate",
        "preview",
        "--slot",
        "0",
        "--reason",
        "need slot",
        "--token",
        next.token,
      ),
    ).toMatchObject({
      terminated: [{ token: next.token, holder: "alice" }],
      by: "coordinator",
      reason: "need slot",
    });
    expect(await check(next.token)).toMatchObject({
      held: false,
      ended: { event: "terminate", actor: "coordinator" },
    });
    const carolScanner = await take("carol", "scanner");
    expect(
      await as("coordinator", "terminate", "scanner", "--reason", "switch operator"),
    ).toMatchObject({ terminated: [{ token: carolScanner.token }] });
    const byAgent = [await take("carol"), await take("carol", "scanner")];
    expect(
      await as("coordinator", "terminate", "--agent", "carol", "--reason", "session disappeared"),
    ).toMatchObject({
      terminated: byAgent.map(({ token }) => ({ token })),
      by: "coordinator",
    });
    expect(await check(bob.token)).toMatchObject({ held: true, holder: "bob" });

    const online = await observe("online", "session-start");
    const onlineClaim = await take(online);
    const onlineScanner = await take(online, "scanner");
    await observe("online", "session-end");
    expect(await cli("identity", "show", online)).toMatchObject({ state: "closed" });
    expect(await check(onlineClaim.token)).toMatchObject({
      held: false,
      ended: { event: "session-end", actor: online, reason: "native session ended" },
    });
    expect(await check(onlineScanner.token, "scanner")).toMatchObject({
      held: false,
      ended: { event: "session-end" },
    });
    expect(await check(bob.token)).toMatchObject({ held: true, holder: "bob" });

    const early = sessionIdentity({ provider: "pi", nativeSessionId: "early" });
    const earlyClaim = await take(early, "scanner");
    expect(await take(early, "scanner")).toEqual({ ...earlyClaim, existing: true });
    expect(await cli("identity", "list")).toMatchObject({
      identities: [{ identity: online }],
      total: 1,
    });
    expect(await observe("early", "session-start")).toBe(early);

    const offline = await observe("offline", "session-start");
    const offlineClaim = await take(offline);
    expect(offlineClaim.slot).toBe(0);
    await configure(false);
    await lake("restart");
    expect(await failure("lease", "list")).toMatchObject({ code: "not-found" });
    await observe("early", "session-end");
    await observe("offline", "session-end");
    expect(await cli("identity", "show", offline)).toMatchObject({ state: "closed" });
    expect(await cli("agent", "activity", "peek", offline)).toMatchObject({
      stream: { eventCount: 2 },
    });
    await configure(true);
    await lake("restart");
    expect(await check(offlineClaim.token)).toMatchObject({
      held: false,
      ended: { event: "session-end", actor: offline, reason: "native session ended" },
    });
    expect(await check(earlyClaim.token, "scanner")).toMatchObject({
      held: false,
      ended: { event: "session-end", actor: early, reason: "native session ended" },
    });
    expect(await check(bob.token)).toMatchObject({ held: true, slot: 1, holder: "bob" });
  } finally {
    await host.close();
  }
}, 30_000);

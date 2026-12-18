// From the repo root, run mise exec -- bun scripts/activity-incidents.ts
// Allow a minute for the real Mail reply interval. Emits synthetic CLI receipts.

import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { source, system, type System } from "../tests/blackbox/fixtures/system.ts";

const extensions = ["batteries", "identity", "flags", "agents", "work", "mail"];
const peer = "incident-reviewer";
const replyMs = 46_000;
const chunkBytes = 512;
const longMarker = "long-work-update-tail";
// Synthetic. Never inspect or signal this PID.
const launchPid = 902104;
const releaseReasons = "Recovery handed off after verification";
const evidenceResource = "incident-mail-reply";
const id = z.string().regex(/^[0-9]{3}-[a-z]+-[a-z]+$/u);
const integer = z.int().nonnegative();
const eventId = z.int().positive();
const field = z.enum(["input", "output", "error", "message"]);
const named = z.object({ id });
const registration = z.object({ identity: z.string(), runId: id, external: z.literal(true) });
const stream = z.object({ id, run: id, identity: z.string(), provider: z.literal("pi") });
const event = z.object({
  sequence: eventId,
  at: integer,
  activity: id,
  callId: z.string().nullable(),
  kind: z.string(),
  outcome: z.string().nullable(),
  summary: z.string(),
  text: z.object({ state: z.string(), field: field.nullable(), offeredBytes: integer.nullable() }),
});
const searchPage = z.object({
  events: z.array(event),
  complete: z.boolean(),
  omissions: z.array(z.object({ reason: z.string(), count: eventId })),
  nextCursor: eventId.nullable(),
});
const body = z.object({
  parts: z.array(z.object({ part: z.literal("whole"), text: z.string() })),
  nextOffset: eventId.nullable(),
  omittedBytes: z.literal(0),
});
const detail = z.object({
  status: z.literal("found"),
  stream,
  event,
  paired: event.nullable(),
  neighbors: z.array(event),
  body: body.nullable(),
});
const mailHeader = z.object({
  id,
  from: z.string(),
  to: z.string(),
  sentAt: integer,
  status: z.enum(["sent", "delivered", "acknowledged", "undeliverable"]),
  acknowledgedAt: integer.nullable(),
  repliesTo: id.nullable(),
  about: z.array(id),
});
const recordedDelivery = z.object({
  status: z.literal("recorded"),
  by: z.string(),
  at: z.iso.datetime(),
  resource: z.object({ id: z.uuid(), target: z.string(), source: id }),
  revision: z.object({ kind: z.literal("unversioned") }),
});
const workDetail = z.object({
  item: z.object({
    id,
    assignment: z.null(),
    delivery: recordedDelivery,
    acceptance: z.object({ status: z.literal("pending") }),
  }),
  history: z.object({
    assignments: z.array(
      z.object({
        id: z.uuid(),
        assignee: z.string(),
        release: z.object({ by: z.string(), reason: z.string(), at: z.iso.datetime() }),
      }),
    ),
  }),
});
const redactReply = z.object({
  outcomes: z.array(z.object({ event: eventId, outcome: z.string() })),
});
const versionReply = z.object({
  cli_version: z.string(),
  cli_build_id: z.string(),
  protocol_version: z.int(),
});
const lakeInfo = z.object({
  path: z.string(),
  coreVersion: z.string(),
  extensions: z.array(z.object({ name: z.string(), source: z.string(), version: z.string() })),
});

type Field = z.infer<typeof field>;
type Event = z.infer<typeof event>;
type Detail = z.infer<typeof detail>;
type Call =
  | { kind: "tool-started"; callId: string; value: string }
  | { kind: "tool-ended"; callId: string; value: string; outcome: "failed" | "completed" };

async function runTrial(): Promise<void> {
  for (const key of [
    "BOTLAKE_TEST_COMPAT_BIN",
    "BL_RUN_REFERENCE",
    "BL_NATIVE_SESSION_ID",
    "BL_NATIVE_PROVIDER",
    "BL_AGENT_SEAT",
    "BL_AUDIENCE",
    "BL_MODEL",
    "BL_EFFORT",
  ]) {
    delete process.env[key];
  }
  const revision = Bun.spawnSync(["/usr/bin/git", "rev-parse", "HEAD"], { cwd: source });
  assert.equal(revision.exitCode, 0, revision.stderr.toString());
  const status = Bun.spawnSync(
    [
      "/usr/bin/git",
      "status",
      "--porcelain",
      "--",
      "packages",
      "extensions",
      "plugins",
      "cli",
      "bun.lock",
    ],
    { cwd: source },
  );
  assert.equal(status.exitCode, 0, status.stderr.toString());
  report({
    revision: revision.stdout.toString().trim(),
    packageSourceChanges: status.stdout.toString().trim().split("\n").filter(Boolean),
  });
  const host = await system();
  try {
    const workspace = await host.workspace(
      "activity-incidents",
      extensions.map((name) => `@botlake/extension-${name}`),
    );
    await host.botlake(["lake", "start", "--workspace", workspace]);
    await proveProvenance(host, workspace);
    const cli = (args: string[], ok = true) => host.cli(["--workspace", workspace, ...args], ok);
    const mail = (identity: string, ...args: string[]) =>
      cli(["--identity", identity, "mail", ...args]);
    await discover(host, workspace);

    const base = Date.now() - 120_000;
    async function seed(
      name: string,
      build: (work: string, send: () => Promise<string>) => Promise<Call[]>,
    ) {
      const session = {
        command: "native",
        provider: "pi",
        nativeSessionId: name,
        cwd: workspace,
        event: "metadata",
        audience: "agent",
      };
      const native = registration.parse(await host.bl(workspace, "agent", session));
      const work = named.parse(
        await host.bl(workspace, "work", {
          command: "create",
          title: name,
          purpose: "implementation",
        }),
      ).id;
      const send = async () => {
        const sent = mailHeader.parse(
          await mail(
            native.identity,
            "send",
            peer,
            name,
            "Please decide whether to proceed with the recovery.",
            "--about",
            work,
          ),
        );
        assert.equal(sent.status, "sent");
        return JSON.stringify(sent);
      };
      const observe = async (at: number, { value, ...activity }: Call) => {
        const size = Buffer.byteLength(value);
        const observed = await sendObservation(host, workspace, {
          ...session,
          capture: { version: 1, id: crypto.randomUUID(), observedAt: at },
          activity: [
            {
              ...activity,
              tool: "bash",
              summary: "",
              truncated: value.length > 2048,
              text: { kind: "whole", value, offeredBytes: size, capturedBytes: size },
            },
          ],
        });
        assert.deepEqual(observed, native);
      };
      const calls = await build(work, send);
      for (const [index, call] of calls.entries()) await observe(base + index * 1000, call);
      // Return a run scope, never the fixture's Mail or Work IDs.
      return { runId: native.runId, observe };
    }

    const first = await seed("long work update", async (work, send) => {
      const resource = `${"padding ".repeat(315)}${longMarker}`;
      const failed = z
        .string()
        .min(1)
        .parse(
          await cli(
            ["--json", "work", "deliver", "unversioned", work, "--resource", resource],
            false,
          ),
        );
      z.object({
        code: z.literal("work-resource"),
        message: z.string().includes(longMarker),
      }).parse(JSON.parse(failed));
      return [
        {
          kind: "tool-started",
          callId: "attempt",
          value: `bl work deliver unversioned ${work} --resource '${resource}'`,
        },
        {
          kind: "tool-ended",
          callId: "attempt",
          outcome: "failed",
          value: `work-delivery-refused\n${failed}`,
        },
        { kind: "tool-started", callId: "retry", value: "Send incident handoff by Mail" },
        {
          kind: "tool-ended",
          callId: "retry",
          outcome: "completed",
          value: `work-retry-receipt\n${await send()}`,
        },
      ];
    });
    const launch = await seed("double launch failure", async (_work, send) => [
      { kind: "tool-started", callId: "launch-a", value: "Launch fixture listener A" },
      { kind: "tool-started", callId: "launch-b", value: "Launch fixture listener B" },
      {
        kind: "tool-ended",
        callId: "launch-a",
        outcome: "failed",
        value: "listener-port-busy for launch A",
      },
      {
        kind: "tool-ended",
        callId: "launch-b",
        outcome: "failed",
        value: "listener-port-busy for launch B",
      },
      { kind: "tool-started", callId: "inspect", value: "Inspect fixture listeners" },
      {
        kind: "tool-ended",
        callId: "inspect",
        outcome: "completed",
        value: `shared-listener-pid ${launchPid}`,
      },
      { kind: "tool-started", callId: "remove", value: `Remove synthetic listener ${launchPid}` },
      {
        kind: "tool-ended",
        callId: "remove",
        outcome: "completed",
        value: `removed-listener-receipt ${launchPid}\n${await send()}`,
      },
      {
        kind: "tool-started",
        callId: "unmatched",
        value: "Probe fixture listener without an end event",
      },
    ]);
    const objections = await seed("release age objection", async (_work, send) => [
      { kind: "tool-started", callId: "release-age", value: "Check the synthetic release age" },
      {
        kind: "tool-ended",
        callId: "release-age",
        outcome: "failed",
        value: "minimum-release-age: synthetic candidate too young",
      },
      { kind: "tool-started", callId: "draft", value: "Prepare a Mail objection" },
      {
        kind: "tool-ended",
        callId: "draft",
        outcome: "completed",
        value: "objection-draft only; no Mail receipt",
      },
      { kind: "tool-started", callId: "object", value: "Send the Mail objection" },
      {
        kind: "tool-ended",
        callId: "object",
        outcome: "completed",
        value: `objection-mail-receipt\n${await send()}`,
      },
    ]);
    await awaitStored(host, workspace, [first.runId, launch.runId, objections.runId]);

    async function search(
      run: string,
      phrase: string,
      where: Field,
      since = base,
      until = base + 9_000,
    ) {
      const events: Event[] = [];
      const omissions = [];
      let cursor: number | null = 0;
      let pages = 0;
      do {
        const page: z.infer<typeof searchPage> = searchPage.parse(
          await cli([
            "agent",
            "activity",
            "search",
            phrase,
            "--run",
            run,
            "--field",
            where,
            "--since",
            String(since),
            "--until",
            String(until),
            "--limit",
            "1",
            "--after",
            String(cursor),
          ]),
        );
        assert.equal(page.complete, page.omissions.length === 0);
        assert.ok(
          page.nextCursor === null || page.nextCursor > cursor,
          "Search cursor did not advance",
        );
        events.push(...page.events);
        for (const omission of page.omissions) {
          if (omission.reason === "budget-reached") {
            assert.notEqual(page.nextCursor, null, "Budget reached without a continuation");
          } else omissions.push(omission);
        }
        cursor = page.nextCursor;
        pages++;
      } while (cursor !== null);
      return { events, omissions, pages };
    }

    async function hits(run: string, phrase: string, where: Field, count = 1) {
      const result = await search(run, phrase, where);
      assert.deepEqual(result.omissions, [], `Incomplete search: ${phrase}`);
      assert.equal(result.events.length, count, `Match count: ${phrase}`);
      for (const match of result.events) assert.equal(match.text.field, where);
      return result;
    }

    const show = async (sequence: number, around = 0, offset = 0) =>
      detail.parse(
        await cli([
          "agent",
          "activity",
          "show",
          String(sequence),
          "--around",
          String(around),
          "--offset",
          String(offset),
          "--max-bytes",
          String(chunkBytes),
        ]),
      );
    async function inspect(run: string, selected: Event) {
      const opened = await show(selected.sequence, 4);
      assert.equal(opened.stream.run, run);
      assert.equal(opened.event.sequence, selected.sequence);
      assert.equal(opened.event.activity, opened.stream.id);
      assert.equal(opened.event.at, selected.at);
      const paired = opened.paired;
      assert.ok(paired !== null, `No pair for ${selected.sequence}`);
      assert.equal(paired.activity, selected.activity);
      assert.equal(paired.callId, selected.callId);
      assert.notEqual(paired.kind, selected.kind);
      const neighbors = opened.neighbors.map(({ sequence }) => sequence);
      assert.deepEqual(
        neighbors,
        [...new Set(neighbors)].toSorted((a, b) => a - b),
      );
      assert.ok(!neighbors.includes(selected.sequence));
      return { opened, paired, neighbors };
    }

    async function readBody(opened: Detail) {
      let part = opened.body;
      assert.ok(part !== null, `No body: ${opened.event.sequence}`);
      let text = "";
      while (true) {
        const chunk = part.parts.map(({ text: value }) => value).join("");
        assert.ok(Buffer.byteLength(chunk) <= chunkBytes);
        text += chunk;
        if (part.nextOffset === null) break;
        assert.ok(chunk.length > 0);
        assert.equal(part.nextOffset, Buffer.byteLength(text));
        part = (await show(opened.event.sequence, 0, part.nextOffset)).body;
        assert.ok(part !== null, `Missing continuation: ${opened.event.sequence}`);
      }
      assert.equal(Buffer.byteLength(text), opened.event.text.offeredBytes);
      return text;
    }

    async function verifyReceipt(opened: Detail, marker: string, delay = 0) {
      const result = await readBody(opened);
      assert.ok(result.startsWith(`${marker}\n`));
      const receipt = mailHeader.parse(JSON.parse(result.slice(marker.length + 1)));
      const [work] = receipt.about;
      assert.ok(work !== undefined && receipt.about.length === 1);
      assert.equal(receipt.status, "sent");
      assert.equal(receipt.from, opened.stream.identity);
      assert.equal(receipt.to, peer);
      const read = async () => mailHeader.parse(await mail(peer, "read", receipt.id));
      assert.deepEqual(await read(), receipt);
      const ack = z
        .object({ id, status: z.literal("acknowledged"), acknowledged: z.literal(true) })
        .parse(await mail(peer, "ack", receipt.id));
      assert.equal(ack.id, receipt.id);
      const seen = await read();
      assert.equal(seen.status, "acknowledged");
      assert.ok(seen.acknowledgedAt !== null);
      const replies = async () =>
        z
          .object({ messages: z.array(mailHeader), nextOffset: z.null() })
          .parse(await cli(["mail", "list", "--replies-to", receipt.id])).messages;
      assert.deepEqual(await replies(), [], "An ack is not a decision");
      const workState = async () => cli(["work", "show", work, "--show-history"]);
      const pending = z.object({
        item: z.object({ id, delivery: z.object({ status: z.literal("pending") }) }),
      });
      assert.equal(pending.parse(await workState()).item.id, work);

      if (delay > 0) await Bun.sleep(Math.max(0, receipt.sentAt + delay - Date.now()));
      const decision = "Proceed with the verified recovery.";
      const reply = mailHeader.parse(await mail(peer, "reply", receipt.id, decision));
      const [found] = await replies();
      assert.deepEqual(found, reply);
      assert.equal(reply.repliesTo, receipt.id);
      assert.equal(reply.from, peer);
      assert.equal(reply.to, receipt.from);
      const fullReply = mailHeader
        .extend({ body: z.literal(decision) })
        .parse(await mail(receipt.from, "read", reply.id));
      const elapsedMs = fullReply.sentAt - seen.sentAt;
      if (delay > 0)
        assert.equal(
          Math.floor(elapsedMs / 1000),
          delay / 1000,
          `Actual Mail delta: ${elapsedMs} ms`,
        );
      assert.equal(pending.parse(await workState()).item.id, work, "A reply is not Work delivery");

      const asReviewer = (...args: string[]) => cli(["--identity", peer, "work", ...args]);
      const { assignment } = z
        .object({ assignment: z.object({ id: z.uuid() }) })
        .parse(await asReviewer("claim", work, "--assignee", peer));
      const resource = z
        .object({ id: z.uuid() })
        .parse(await asReviewer("resource", "add", work, evidenceResource, `mail:${reply.id}`));
      const { delivery } = z
        .object({ delivery: recordedDelivery })
        .parse(await asReviewer("deliver", "unversioned", work, "--resource", resource.id));
      assert.equal(
        named
          .extend({ released: z.literal(true) })
          .parse(
            await asReviewer(
              "release",
              work,
              "--assignment-id",
              assignment.id,
              "--reason",
              releaseReasons,
            ),
          ).id,
        work,
      );
      const proven = workDetail.parse(await workState());
      assert.equal(proven.item.id, work);
      assert.deepEqual(proven.item.delivery, delivery);
      assert.deepEqual(delivery.resource, {
        id: resource.id,
        target: `mail:${reply.id}`,
        source: work,
      });
      assert.equal(delivery.by, peer);
      assert.equal(proven.history.assignments.length, 1);
      assert.deepEqual(
        proven.history.assignments.map((entry) => [
          entry.id,
          entry.assignee,
          entry.release.by,
          entry.release.reason,
        ]),
        [[assignment.id, peer, peer, releaseReasons]],
      );
      return {
        work,
        receipt: receipt.id,
        reply: reply.id,
        sentAt: seen.sentAt,
        acknowledgedAt: seen.acknowledgedAt,
        repliedAt: fullReply.sentAt,
        elapsedMs,
        assignment: assignment.id,
      };
    }

    const [error] = (await hits(first.runId, "work-delivery-refused", "error")).events;
    assert.ok(error !== undefined);
    assert.equal(error.outcome, "failed");
    const rejected = await inspect(first.runId, error);
    const [longHit] = (await hits(first.runId, longMarker, "input")).events;
    assert.equal(longHit?.sequence, rejected.paired.sequence);
    assert.equal((await search(first.runId, longMarker, "input", base + 1000)).events.length, 0);
    const longInput = await show(rejected.paired.sequence);
    assert.ok(!longInput.event.summary.includes(longMarker));
    const markerOffset = (await readBody(longInput)).indexOf(longMarker);
    assert.ok(markerOffset > 2048, `Marker at ${markerOffset}`);
    const [retry] = (await hits(first.runId, "work-retry-receipt", "output")).events;
    assert.ok(retry !== undefined && rejected.neighbors.includes(retry.sequence));
    const recoveredRetry = await inspect(first.runId, retry);
    assert.equal(recoveredRetry.paired.callId, "retry");
    const firstProof = await verifyReceipt(recoveredRetry.opened, "work-retry-receipt");
    const byReceipt = await hits(first.runId, firstProof.receipt, "output");
    assert.deepEqual(
      byReceipt.events.map(({ sequence }) => sequence),
      [retry.sequence],
    );
    assert.match(
      await readBody(longInput),
      new RegExp(`work deliver unversioned ${firstProof.work} `, "u"),
    );
    report({
      incident: "long-work-update",
      run: first.runId,
      error: error.sequence,
      input: rejected.paired.sequence,
      result: retry.sequence,
      markerOffset,
      ...firstProof,
    });

    const failures = await hits(launch.runId, "listener-port-busy", "error", 2);
    assert.ok(failures.pages >= 2);
    const [failedA, failedB] = await Promise.all(
      failures.events.map((match) => inspect(launch.runId, match)),
    );
    assert.ok(failedA !== undefined && failedB !== undefined);
    assert.deepEqual([failedA.paired.callId, failedB.paired.callId], ["launch-a", "launch-b"]);
    assert.ok(
      failedB.paired.sequence < failedA.opened.event.sequence,
      "Expected concurrent launch calls",
    );
    const [pidResult] = (await hits(launch.runId, "shared-listener-pid", "output")).events;
    const [removeResult] = (await hits(launch.runId, "removed-listener-receipt", "output")).events;
    assert.ok(
      pidResult !== undefined &&
        removeResult !== undefined &&
        failedB.neighbors.includes(removeResult.sequence),
    );
    const identified = await inspect(launch.runId, pidResult);
    const removed = await inspect(launch.runId, removeResult);
    assert.equal(await readBody(identified.opened), `shared-listener-pid ${launchPid}`);
    assert.match(removed.paired.summary, new RegExp(String(launchPid), "u"));
    const unmatched = removed.opened.neighbors.find(({ callId }) => callId === "unmatched");
    assert.ok(unmatched !== undefined);
    assert.equal((await show(unmatched.sequence)).paired, null);
    const launchProof = await verifyReceipt(
      removed.opened,
      `removed-listener-receipt ${launchPid}`,
    );
    report({
      incident: "double-launch-failure",
      run: launch.runId,
      failures: failures.events.map(({ sequence }) => sequence),
      launchInputs: [failedA.paired.sequence, failedB.paired.sequence],
      sharedPid: launchPid,
      identified: pidResult.sequence,
      removed: removeResult.sequence,
      unmatched: unmatched.sequence,
      pages: failures.pages,
      ...launchProof,
    });

    const [ageError] = (await hits(objections.runId, "minimum-release-age", "error")).events;
    const [draft] = (await hits(objections.runId, "objection-draft", "output")).events;
    const [objection] = (await hits(objections.runId, "objection-mail-receipt", "output")).events;
    assert.ok(ageError !== undefined && draft !== undefined && objection !== undefined);
    const age = await inspect(objections.runId, ageError);
    assert.ok(age.neighbors.includes(objection.sequence));
    assert.equal(
      await readBody(await show(draft.sequence)),
      "objection-draft only; no Mail receipt",
    );
    const foundObjection = await inspect(objections.runId, objection);
    assert.equal(foundObjection.paired.callId, "object");
    const objectionProof = await verifyReceipt(
      foundObjection.opened,
      "objection-mail-receipt",
      replyMs,
    );
    const simulatedReplyAt = objection.at + replyMs;
    // This is simulated observation time, not a substitute for the Mail receipt timestamps.
    await objections.observe(objection.at, {
      kind: "tool-started",
      callId: "simulated-reply",
      value: "Wait for isolated fixture Mail reply",
    });
    await objections.observe(simulatedReplyAt, {
      kind: "tool-ended",
      callId: "simulated-reply",
      outcome: "completed",
      value: `simulated-reply-observation ${objectionProof.reply}`,
    });
    await awaitStored(host, workspace, [objections.runId]);
    const [simulatedMatch] = (
      await search(
        objections.runId,
        "simulated-reply-observation",
        "output",
        base,
        simulatedReplyAt + 1000,
      )
    ).events;
    assert.ok(simulatedMatch !== undefined);
    const simulated = await inspect(objections.runId, simulatedMatch);
    assert.equal(simulated.paired.at, objection.at);
    assert.equal(simulated.opened.event.at, simulatedReplyAt);
    assert.equal(
      await readBody(simulated.opened),
      `simulated-reply-observation ${objectionProof.reply}`,
    );
    assert.equal(foundObjection.opened.event.at, base + 5000);
    report({
      incident: "release-age-objection",
      run: objections.runId,
      error: ageError.sequence,
      draft: draft.sequence,
      result: objection.sequence,
      simulatedSendAt: objection.at,
      simulatedReplyAt,
      simulatedEvents: [simulated.paired.sequence, simulatedMatch.sequence],
      ...objectionProof,
    });

    const redact = async () =>
      redactReply.parse(await cli(["agent", "activity", "redact", String(retry.sequence)]));
    assert.deepEqual((await redact()).outcomes, [{ event: retry.sequence, outcome: "redacted" }]);
    assert.deepEqual((await redact()).outcomes, [
      { event: retry.sequence, outcome: "already-redacted" },
    ]);
    const hidden = await show(retry.sequence);
    assert.equal(hidden.event.text.state, "redacted");
    assert.equal(hidden.event.summary, "");
    assert.equal(hidden.body, null);
    const freshPair = await show(recoveredRetry.paired.sequence, 4);
    assert.equal(freshPair.paired?.text.state, "redacted");
    assert.equal(freshPair.paired.summary, "");
    const missing = await search(first.runId, firstProof.receipt, "output");
    assert.deepEqual(missing.events, []);
    assert.deepEqual(missing.omissions, [{ reason: "redacted", count: 1 }]);
    const peek = z
      .object({ recent: z.array(event) })
      .parse(await cli(["agent", "activity", "peek", first.runId, "--show-events"]));
    const preview = peek.recent.find(({ sequence }) => sequence === retry.sequence);
    assert.equal(preview?.text.state, "redacted");
    assert.equal(preview.summary, "");
    await hits(launch.runId, "removed-listener-receipt", "output");
    assert.equal(
      mailHeader.parse(await mail(peer, "read", firstProof.receipt)).status,
      "acknowledged",
    );
    report({
      passed: true,
      redacted: retry.sequence,
      omissions: missing.omissions,
      limitation:
        "A fresh Activity reader cannot recover the removed receipt; a separately known Mail ID still resolves. Synthetic native observations, PID and release-age error; real Mail elapsed milliseconds, not simulated Mail time.",
    });
  } finally {
    await host.close();
  }
}

// Packaged CLI boundary -------------------------------------------------------

function report(evidence: object): void {
  console.log(JSON.stringify(evidence));
}

async function proveProvenance(host: System, workspace: string): Promise<void> {
  const workspacePath = await realpath(workspace);
  const info = lakeInfo.parse(await host.botlake(["lake", "info", "--workspace", workspace]));
  assert.equal(info.path, workspacePath);
  assert.deepEqual(
    info.extensions.map(({ name }) => name),
    extensions,
  );
  for (const extension of info.extensions) {
    assert.ok(
      extension.source.startsWith(
        join(workspacePath, "node_modules", `@botlake/extension-${extension.name}`) + "/",
      ),
    );
  }
  const core = z
    .object({ version: z.string() })
    .parse(await Bun.file(join(workspace, "node_modules/@botlake/core/package.json")).json());
  assert.equal(info.coreVersion, core.version);
  const bl = Bun.spawnSync([host.blBin, "--version"], { cwd: workspace, env: host.env });
  assert.equal(bl.exitCode, 0, bl.stderr.toString());
  const packages = await Promise.all(
    Object.entries(host.packages).map(async ([name, specifier]) => {
      const path = fileURLToPath(specifier);
      assert.ok(path.startsWith(host.dir + "/"), `Not a private tarball: ${specifier}`);
      return {
        name,
        specifier,
        sha256: Bun.CryptoHasher.hash("sha256", await Bun.file(path).arrayBuffer(), "hex"),
      };
    }),
  );
  report({
    info,
    packages,
    bl: versionReply.parse(JSON.parse(bl.stdout.toString())),
    botlake: versionReply.parse(await host.botlake(["--version"])),
  });
}

async function discover(host: System, workspace: string): Promise<void> {
  for (const path of [
    ["agent", "native"],
    ["agent", "activity"],
    ...["search", "show", "redact", "list", "peek"].map((leaf) => ["agent", "activity", leaf]),
    ...["send", "read", "ack", "reply", "list"].map((leaf) => ["mail", leaf]),
    ...["create", "show", "claim", "release"].map((leaf) => ["work", leaf]),
    ["work", "resource", "add"],
    ["work", "deliver", "unversioned"],
  ]) {
    const [help, prime] = await Promise.all([
      host.cli(["--workspace", workspace, "help", ...path]),
      host.cli(["--workspace", workspace, "prime", ...path]),
    ]);
    const envelope = z
      .array(z.object({ name: z.string(), path: z.array(z.string()) }).loose())
      .length(1);
    report({ help: envelope.parse(help), prime: envelope.parse(prime) });
  }
  const reply = await host.cli(["--workspace", workspace, "schema", "agent"]);
  const schema = z
    .array(
      z.object({
        jsonSchema: z.object({
          input: z.object({
            oneOf: z.array(
              z.object({
                properties: z
                  .object({
                    command: z.object({ const: z.string() }).optional(),
                    capture: z.unknown().optional(),
                    activity: z.unknown().optional(),
                  })
                  .loose()
                  .optional(),
              }),
            ),
          }),
        }),
      }),
    )
    .length(1)
    .parse(reply);
  const native = schema[0]?.jsonSchema.input.oneOf.find(
    ({ properties }) => properties?.command?.const === "native",
  );
  report({ nativeSchema: native?.properties });
  assert.ok(
    native?.properties?.capture !== undefined && native.properties.activity !== undefined,
    "Candidate schema does not advertise native capture",
  );
}

async function sendObservation(host: System, workspace: string, input: object) {
  const child = Bun.spawn([host.blBin, "--workspace", workspace, "--input", "-", "agent"], {
    cwd: workspace,
    env: host.env,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(exit, 0, `agent native stdin: ${stderr}`);
  return registration.parse(JSON.parse(stdout));
}

async function awaitStored(host: System, workspace: string, runs: string[]): Promise<void> {
  for (const run of runs) {
    const deadline = performance.now() + 10_000;
    while (true) {
      const page = z
        .object({ events: z.array(event).min(1), nextCursor: z.null() })
        .parse(await host.cli(["--workspace", workspace, "agent", "activity", "list", run]));
      for (const row of page.events)
        assert.ok(
          ["stored", "pending"].includes(row.text.state),
          `Event ${row.sequence}: ${JSON.stringify(row.text)}`,
        );
      if (page.events.every((row) => row.text.state === "stored")) break;
      assert.ok(
        performance.now() < deadline,
        `Store remained pending in ${run}: ${JSON.stringify(page.events.map(({ sequence, text }) => ({ sequence, text })))}`,
      );
      await Bun.sleep(50);
    }
  }
}

await runTrial();
